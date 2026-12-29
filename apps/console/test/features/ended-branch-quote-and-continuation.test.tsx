// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { appendDraftAttachments, readDraftAttachments, resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readDraftState } from "@/core/state/drafts.ts";
import { App } from "@/app/App.tsx";
import { coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { flushUntil, setTextareaValue } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 25, 7, 15, 0);

function makeStore(actors: WireActor[], openIssues: WireIssueSummary[] = []) {
	const store = new SyncStore();
	store.hydrate({
		epoch: "E-5451", minSeq: 1, seq: 20, serverTime: NOW, build: "test", openIssues, issueDeps: [],
		recentMessages: [], actors,
	});
	return store;
}

describe("ended BranchConversation quoting, draft + attachment continuation, and 409 race handling", () => {
	afterEach(() => {
		coldCache.clear();
		resetWorkspaceDrafts(true);
		localStorage.clear();
		window.history.replaceState(null, "", "/");
		vi.restoreAllMocks();
	});

	it(
		"1) allows quoting whole messages and selected snippets in ended worker sessions and carries " +
			"quote + actor/issue context to linked issue draft",
		async () => {
		const issue: WireIssueSummary = {
			id: "I5451", title: "后台对话续聊修复", state: "open", status: "doing", priority: 2,
			updatedAt: NOW, hasArtifacts: false, artifactCount: 0, sources: [],
		};
		const actor: WireActor = { id: "w-issue-end", issueId: "I5451", name: "审计助手", kind: "worker",
			status: "exited", updatedAt: NOW };
		const store = makeStore([actor], [issue]);
		const openIssue = vi.fn();

		vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes({
			agent: actor.id,
			rounds: [{ id: 1, at: NOW, reply: { ref: "msg:end-1", from: actor.id, at: NOW, text: "第三项因样本不足暂未纳入统计口径。" } }],
		}));

		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			act(() => root.render(<BranchConversation actor={actor} issues={[issue]} store={store}
				liveLane={new LiveLaneStore()} onOpenIssue={openIssue} />));
			await flushUntil(() => !!host.querySelector('[data-branch-message="msg:end-1"]'));

			const quoteBtn = host.querySelector<HTMLButtonElement>('[data-branch-message="msg:end-1"] [data-message-quote]');
			expect(quoteBtn).not.toBeNull();
			act(() => quoteBtn!.click());

			expect(openIssue).toHaveBeenCalledWith("I5451", ["I5451"]);
			const issueDraftKey = draftKeyForIssue("I5451");
			const saved = readDraftState(issueDraftKey);
			expect(saved.quote).not.toBeNull();
			expect(saved.quote?.scopeKey).toBe(issueDraftKey);
			expect(saved.quote?.sourceMessageId).toBe("msg:end-1");
			expect(saved.quote?.excerpt).toContain("第三项因样本不足暂未纳入统计口径");
			expect(saved.quote?.authorLabel).toContain("审计助手");
			expect(saved.quote?.authorLabel).toContain("w-issue-end");
			expect(saved.quote?.authorLabel).toContain("I5451");

			// Text selection snippet quoting also stays active in ended sessions
			const msgRow = host.querySelector<HTMLElement>('[data-branch-message="msg:end-1"]')!;
			const textNode = msgRow.querySelector("p")?.firstChild;
			expect(textNode).toBeTruthy();
			const range = document.createRange();
			range.setStart(textNode!, 0);
			range.setEnd(textNode!, 7);
			const sel = window.getSelection()!;
			sel.removeAllRanges();
			sel.addRange(range);
			act(() => {
				msgRow.querySelector<HTMLElement>("div[class*='min-w-0']")!.dispatchEvent(new MouseEvent(
					"mouseup", { bubbles: true }));
			});
			const quoteSnippetBtn = msgRow.querySelector<HTMLButtonElement>("[data-quote-selection]");
			expect(quoteSnippetBtn).not.toBeNull();
			act(() => quoteSnippetBtn!.click());
			expect(readDraftState(issueDraftKey).quote?.excerpt).toBe("第三项因样本不");
			sel.removeAllRanges();
		} finally {
			act(() => root.unmount());
			host.remove();
		}
	});

	it("2) provides '转到主对话继续追问' and forwards message quotes into Main Chat draft (/) when ended worker has no issueId",
		async () => {
		const actor: WireActor = { id: "del-sim-no-issue", name: "无工单调研", kind: "worker", status: "exited", updatedAt: NOW };
		const store = makeStore([actor]);

		vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes({
			agent: actor.id,
			rounds: [{ id: 1, at: NOW, reply: { ref: "msg:no-issue-1", from: actor.id, at: NOW, text: "已完成三家竞品定价抓取与对比。" } }],
		}));

		window.history.replaceState(null, "", "/conversations/del-sim-no-issue");
		const popSpy = vi.fn();
		window.addEventListener("popstate", popSpy);
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={new LiveLaneStore()} />));
			await flushUntil(() => !!host.querySelector('[data-branch-message="msg:no-issue-1"]'));

			const continueBtn = host.querySelector<HTMLButtonElement>("[data-ended-continue]");
			expect(continueBtn?.textContent).toBe("转到主对话继续追问");

			// Clicking message quote forwards quote + actor context to Main Chat and navigates to /
			act(() => host.querySelector<HTMLButtonElement>('[data-branch-message="msg:no-issue-1"] [data-message-quote]')!
				.click());
			expect(window.location.pathname).toBe("/");
			expect(popSpy).toHaveBeenCalledTimes(1);

			const mainKey = draftKeyForThread();
			const mainDraft = readDraftState(mainKey);
			expect(mainDraft.quote?.scopeKey).toBe(mainKey);
			expect(mainDraft.quote?.excerpt).toContain("已完成三家竞品定价抓取与对比");
			expect(mainDraft.quote?.authorLabel).toContain("无工单调研");
			expect(mainDraft.quote?.authorLabel).toContain("del-sim-no-issue");

			// Reset and click footer '转到主对话继续追问' directly -> also carries latest worker reply context to Main Chat
			act(() => { resetWorkspaceDrafts(true); });
			window.history.replaceState(null, "", "/conversations/del-sim-no-issue");
			act(() => host.querySelector<HTMLButtonElement>("[data-ended-continue]")!.click());
			expect(window.location.pathname).toBe("/");
			expect(readDraftState(mainKey).quote?.excerpt).toContain("已完成三家竞品定价抓取与对比");
			expect(readDraftState(mainKey).quote?.authorLabel).toContain("del-sim-no-issue");
		} finally {
			window.removeEventListener("popstate", popSpy);
			act(() => root.unmount());
			host.remove();
		}
	});

	it("3) transfers unsent text, quote, and uploaded image/file attachments via '带草稿转到关联工单' / '带草稿转到主对话'", async () => {
		const actorWithIssue: WireActor = { id: "w-draft-issue", issueId: "I5451", name: "实现助手",
			kind: "worker", status: "running", updatedAt: NOW };
		const store = makeStore([actorWithIssue]);
		const branchKey = draftKeyForThread(`actor:${actorWithIssue.id}`);
		const openIssue = vi.fn();

		vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes({
			agent: actorWithIssue.id,
			rounds: [{ id: 1, at: NOW, reply: { ref: "msg:r1", from: actorWithIssue.id, at: NOW, text: "初版补丁已生成。" } }],
		}));

		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			act(() => root.render(<BranchConversation actor={actorWithIssue} store={store}
				liveLane={new LiveLaneStore()} onOpenIssue={openIssue} />));
			await flushUntil(() => !!host.querySelector('[data-branch-message="msg:r1"]'));

			act(() => host.querySelector<HTMLButtonElement>('[data-branch-message="msg:r1"] [data-message-quote]')!.click());
			act(() => appendDraftAttachments(branchKey, [
				{ id: "att-img-1", kind: "image", name: "error-shot.png", url: "/api/images/blob-shot-1",
					mime: "image/png", size: 4096 },
				{ id: "att-file-1", kind: "file", name: "repro.log", url: "/api/files/file-repro-1", size: 1024 },
			]));
			act(() => setTextareaValue(host.querySelector("textarea")!, "请把这张报错截图和日志也一并处理"));

			// Worker exits while user has unsent text, quote, and uploaded attachments
			act(() => root.render(<BranchConversation actor={{ ...actorWithIssue, status: "exited" }}
				store={store} liveLane={new LiveLaneStore()} onOpenIssue={openIssue} />));

			const transferBtn = host.querySelector<HTMLButtonElement>("[data-ended-draft-transfer]");
			expect(transferBtn?.textContent).toBe("带草稿转到关联工单");
			const attLink = host.querySelector<HTMLAnchorElement>('[data-ended-attachment="att-img-1"]');
			expect(attLink?.tagName).toBe("A");
			expect(attLink?.getAttribute("href")).toContain("/api/images/blob-shot-1");

			act(() => transferBtn!.click());
			expect(openIssue).toHaveBeenCalledWith("I5451", undefined);

			// Source branch draft is cleared so nothing remains stranded
			expect(readDraftState(branchKey).text).toBe("");
			expect(readDraftState(branchKey).quote).toBeNull();
			expect(readDraftAttachments(branchKey)).toHaveLength(0);

			// Target issue composer draft receives text, re-scoped quote with actor context, and both attachments
			const issueKey = draftKeyForIssue("I5451");
			expect(readDraftState(issueKey).text).toBe("请把这张报错截图和日志也一并处理");
			expect(readDraftState(issueKey).quote?.scopeKey).toBe(issueKey);
			expect(readDraftState(issueKey).quote?.excerpt).toContain("初版补丁已生成");
			expect(readDraftState(issueKey).quote?.authorLabel).toContain("w-draft-issue");
			expect(readDraftAttachments(issueKey).map((a) => a.name)).toEqual(["error-shot.png", "repro.log"]);

			// Mount target ChatPane for and verify composer displays all transferred items ready to send
			act(() => root.render(<ChatPane issueId={actorWithIssue.issueId} messages={[]} store={store} liveLane={new LiveLaneStore()} />));
			expect(host.querySelector("textarea")?.value).toBe("请把这张报错截图和日志也一并处理");
			expect(host.querySelector("[data-quote-excerpt]")?.textContent).toContain("初版补丁已生成");
			expect(host.querySelector('[data-composer-attachment="att-img-1"]')?.textContent).toContain("error-shot.png");
			expect(host.querySelector('[data-composer-attachment="att-file-1"]')?.textContent).toContain("repro.log");
		} finally {
			act(() => root.unmount());
			host.remove();
		}
	});

	it(
		"4) handles 409 ACTOR_TERMINATED race on POST /api/say gracefully without 502 error, " +
			"preserving text + attachments for '带草稿转到主对话'",
		async () => {
		const actor: WireActor = { id: "w-race", name: "临界助手", kind: "worker", status: "running", updatedAt: NOW };
		const store = makeStore([actor]);
		const branchKey = draftKeyForThread(`actor:${actor.id}`);

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/say")) {
				return new Response(JSON.stringify({
					ok: false,
					code: "ACTOR_TERMINATED",
					error: "Cannot post inbox message to terminal actor w-race (status=exited)",
					targetActorId: "w-race",
					actorStatus: "exited",
				}), { status: 409, headers: { "content-type": "application/json" } });
			}
			return jsonRes({ agent: actor.id, rounds: [] });
		});

		window.history.replaceState(null, "", "/conversations/w-race");
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={new LiveLaneStore()} />));
			await flushUntil(() => !!host.querySelector("textarea"));

			act(() => appendDraftAttachments(branchKey, [
				{ id: "att-race-1", kind: "image", name: "race-shot.png", url: "/api/images/blob-race-1",
					mime: "image/png", size: 2048 },
			]));
			act(() => setTextareaValue(host.querySelector("textarea")!, "交卷瞬间的临界追问"));
			act(() => host.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());

			await flushUntil(() => !!host.querySelector("[data-ended-race-notice]"));
			expect(host.textContent).not.toContain("本地 Leaf 服务暂时不可用");
			expect(host.querySelector("[data-ended-race-notice]")?.textContent).toContain("已结束运行");
			expect(host.querySelector("[data-ended-draft]")?.textContent).toBe("交卷瞬间的临界追问");
			expect(host.querySelector('[data-ended-attachment="att-race-1"]')?.textContent).toContain("race-shot.png");

			const transferBtn = host.querySelector<HTMLButtonElement>("[data-ended-draft-transfer]");
			expect(transferBtn?.textContent).toBe("带草稿转到主对话");
			act(() => transferBtn!.click());

			expect(window.location.pathname).toBe("/");
			const mainKey = draftKeyForThread();
			expect(readDraftState(mainKey).text).toBe("交卷瞬间的临界追问");
			expect(readDraftAttachments(mainKey).map((a) => a.name)).toEqual(["race-shot.png"]);
		} finally {
			act(() => root.unmount());
			host.remove();
		}
	});

	it(
		"5) integrates end-to-end with <App /> router: quoting or transferring from /conversations/" +
			"<actorId> navigates to / and hydrates Main Chat composer",
		async () => {
		const exitedNoIssue: WireActor = { id: "del-sim-app-e2e", name: "独立巡检", kind: "worker",
			status: "exited", parentId: "agent1", updatedAt: NOW };
		const rootActor: WireActor = { id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW };

		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/rounds")) {
				return jsonRes({
					agent: exitedNoIssue.id,
					rounds: [{ id: 1, at: NOW, reply: { ref: "msg:app-1", from: exitedNoIssue.id, at: NOW, text: "巡检发现网关超时阈值偏低。" } }],
				});
			}
			if (url.includes("/api/agents")) return jsonRes({ agents: [rootActor, exitedNoIssue] });
			if (url.includes("/api/onboarding") || url.includes("/api/settings")) {
				return jsonRes({ configured: true, onboardingCompleted: true, configuredRuntimeCount: 1 });
			}
			return jsonRes({ items: [], messages: [], replies: [] });
		});

		syncStore.reset();
		syncStore.hydrate({
			epoch: "E-APP", minSeq: 1, seq: 5, serverTime: NOW, build: "test", openIssues: [], issueDeps: [],
			recentMessages: [], actors: [rootActor, exitedNoIssue],
		});
		syncStore.setAuthState({ checked: true, authenticated: true });
		localStorage.setItem("leaf.onboarding.dismissed", "1");

		window.history.replaceState(null, "", "/conversations/del-sim-app-e2e");
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			act(() => root.render(<App />));
			await flushUntil(() => host.textContent?.includes("巡检发现网关超时阈值偏低") ?? false, 120);
			expect(window.location.pathname).toBe("/conversations/del-sim-app-e2e");

			act(() => host.querySelector<HTMLButtonElement>('[data-branch-message="msg:app-1"] [data-message-quote]')!.click());
			await flushUntil(() => window.location.pathname === "/" && !!host.querySelector("[data-quote-excerpt]"), 120);
			expect(window.location.pathname).toBe("/");
			expect(host.querySelector("[data-quote-author]")?.textContent).toContain("del-sim-app-e2e");
			expect(host.querySelector("[data-quote-excerpt]")?.textContent).toContain("巡检发现网关超时阈值偏低");
		} finally {
			act(() => root.unmount());
			host.remove();
			syncStore.reset();
		}
	});
});

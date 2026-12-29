// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import { draftKeyForIssue, writeDraftState } from "@/core/state/drafts.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { flushLazy } from "../helpers/dom.ts";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

describe("artifacts library quote jump and issue cards", () => {
	let dom: DomHarness;
	const query = (selector: string) => dom.container.querySelector<HTMLElement>(selector);

	beforeEach(() => {
		dom = createDomHarness();
		window.localStorage.clear();
		window.history.replaceState(null, "", "/");
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		coldCache.clear();
		syncStore.setAuthState({ checked: true, authenticated: true });
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
	});

	afterEach(() => {
		dom.unmount();
		coldCache.clear();
		window.localStorage.clear();
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	function seedArtifactsApp(opts: { innerWidth?: number; includeInStore?: boolean } = {}) {
		if (opts.innerWidth) {
			Object.defineProperty(window, "innerWidth", { value: opts.innerWidth, configurable: true, writable: true });
		}
		const now = Date.UTC(2026, 11, 22, 7, 0, 0);
		const issue = makeIssue({
			id: "I5083",
			title: "交付物引用跳转验证工单",
			state: "doing",
			assigneeId: "agent1",
			updatedAt: now,
			hasArtifacts: true,
			artifactCount: 1,
			artifactTabs: [{ id: "art-1", kind: "md", label: "spec.md", path: "deliverables/I5083/spec.md" }],
		});
		const quotedMsg = {
			id: "inbox:9",
			seq: 9,
			threadId: "issue:I5083",
			issueId: "I5083",
			role: "assistant" as const,
			senderId: "agent1",
			senderName: "Master",
			text: "请核对第一版交付物结论",
			createdAt: now - 2_000,
		};
		const latestMsg = {
			id: "inbox:10",
			seq: 10,
			threadId: "issue:I5083",
			issueId: "I5083",
			role: "user" as const,
			text: "收到，稍后看",
			createdAt: now - 1_000,
		};
		syncStore.hydrate(makeBootstrap({
			actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: now }],
			openIssues: [issue],
			recentMessages: opts.includeInStore === false ? [] : [quotedMsg, latestMsg],
		}));
		const issueDraftKey = draftKeyForIssue("I5083");
		writeDraftState(issueDraftKey, {
			text: "补充一条意见",
			choices: [],
			quote: {
				scopeKey: issueDraftKey,
				sourceMessageId: "inbox:9",
				authorLabel: "Master",
				excerpt: "请核对第一版交付物结论",
			},
		});
		window.history.replaceState(null, "", "/artifacts?path=deliverables%2FI5083%2Fspec.md&issue=I5083");
		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/artifacts?")) {
				return Response.json({
					items: [{
						id: "art-1",
						path: "deliverables/I5083/spec.md",
						name: "spec.md",
						label: "spec.md",
						kind: "md",
						issueId: "I5083",
						issueTitle: issue.title,
						issueStatus: "doing",
						projectId: null,
						updatedAt: now,
					}],
					hasMore: false,
				});
			}
			if (url.includes("/api/deliverables/raw") || url.includes("/api/files")) {
				return new Response("# Spec\n\nBody", { status: 200, headers: { "Content-Type": "text/markdown" } });
			}
			if (url.includes("/api/issues/I5083")) {
				return Response.json({ issue: { ...issue, body: "# 详情" }, replies: [quotedMsg, latestMsg] });
			}
			if (url.includes("/api/onboarding/status")) {
				return Response.json({ configured: true, onboardingCompleted: true, configuredRuntimeCount: 1 });
			}
			if (url.includes("/api/issues/owner-rail")) return Response.json({ items: [] });
			if (url.includes("/api/settings")) return Response.json({ ok: true, settings: {}, models: [] });
			if (url.includes("/api/session")) return Response.json({ authRequired: false, authenticated: true });
			return Response.json({ code: "NOT_FOUND", error: `Not found: ${url}` }, { status: 404 });
		}));
	}

	it("opens the quoted draft from the library in the issue thread and highlights the quoted message", async () => {
		seedArtifactsApp({ innerWidth: 1440, includeInStore: false });
		dom.render(<App />);
		await flushLazy(() => !!query('[data-artifact-open-issue]'));
		await flushLazy(() => !!query('[data-pane="chat"] textarea'));
		expect(document.querySelectorAll("textarea")).toHaveLength(1);
		expect(query("[data-artifacts-library-page] textarea")).toBeNull();
		act(() => query('[data-artifact-open-issue]')!.click());
		await flushLazy(() => !!query('[data-pane="chat"] [data-quote-jump="inbox:9"]'));

		act(() => query('[data-quote-jump="inbox:9"]')!.click());

		await flushLazy(() =>
			window.location.pathname === "/issue/I5083" &&
			!!query('[data-message-id="inbox:9"][data-quote-highlighted="true"]'),
		);

		const target = query('[data-message-id="inbox:9"]')!;
		expect(target.dataset.quoteHighlighted).toBe("true");
		expect(target.className).toContain("quote-target-flash");
	});

	it("opens the chat overlay on medium viewports when jumping to a quote from /artifacts", async () => {
		seedArtifactsApp({ innerWidth: 780, includeInStore: true });
		dom.render(<App />);
		await flushLazy(() => !!query('[data-artifact-open-issue]'));
		await flushLazy(() => !!query('[data-pane="chat"] textarea'));
		expect(document.querySelectorAll("textarea")).toHaveLength(1);
		expect(query("[data-artifacts-library-page] textarea")).toBeNull();
		act(() => query('[data-artifact-open-issue]')!.click());
		await flushLazy(() => !!query('[data-pane="chat"] [data-quote-jump="inbox:9"]'));

		act(() => query('[data-quote-jump="inbox:9"]')!.click());

		await flushLazy(() =>
			window.location.pathname === "/issue/I5083" &&
			query('[data-pane="chat"]')?.dataset.chatOverlayOpen === "true" &&
			!!query('[data-message-id="inbox:9"][data-quote-highlighted="true"]'),
		);

		expect(query('[data-pane="chat"]')?.dataset.chatOverlayOpen).toBe("true");
		expect(query('[data-message-id="inbox:9"]')?.className).toContain("quote-target-flash");
	});

	it("renders ![[Ixxxx]] embedded issue cards in workbench replies and supports drilling into them", async () => {
		const now = Date.UTC(2026, 11, 22, 7, 10, 0);
		const issue = makeIssue({ id: "I5083", title: "主工单", state: "doing", assigneeId: "root", updatedAt: now });
		const targetIssue = makeIssue({
			id: "I5099",
			title: "关联目标工单标题",
			bodyPreview: "这是关联目标工单的摘要说明",
			state: "doing",
			assigneeId: "root",
			updatedAt: now - 1_000,
		});
		const reply = {
			id: "inbox:21",
			seq: 21,
			role: "assistant" as const,
			senderId: "root",
			text: "请结合下面这张工单一起看：\n\n![[I5099]]",
			createdAt: now,
		};
		syncStore.hydrate(makeBootstrap({
			openIssues: [issue, targetIssue],
			recentMessages: [{ ...reply, threadId: "issue:I5083", issueId: "I5083" }],
		}));
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
			String(input).includes("/api/issues/I5083")
				? Response.json({ issue: { ...issue, body: "正文" }, replies: [reply] })
				: Response.json({}),
		);
		window.history.replaceState(null, "", "/issue/I5083");
		syncStore.setAuthState({ checked: true, authenticated: true });
		dom.render(<App />);
		await flushLazy(() => !!query('[data-detail-loaded="true"]') && !!query('[data-message-id="inbox:21"]'));

		const card = query('[data-message-id="inbox:21"] [data-issue-card="I5099"]')!;
		expect(card).toBeTruthy();
		expect(card.dataset.refEmbed).toBe("issue-card");
		expect(card.textContent).not.toContain("#I5099");
		expect(card.textContent).toContain("关联目标工单标题");
		expect(card.textContent).toContain("这是关联目标工单的摘要说明");

		act(() => card.click());
		await flushLazy(() => window.location.pathname === "/issue/I5099");
	});
});

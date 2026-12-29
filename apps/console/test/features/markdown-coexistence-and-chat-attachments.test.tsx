// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { injectArtifactDraft } from "@/app/artifact-draft.ts";
import type { BootstrapResponse, WireArtifactTab } from "@/core/protocol/types.ts";
import { injectComposerDraft, toggleComposerDraftItem } from "@/core/state/draft-injection.ts";
import { clearDraft, draftKeyForIssue, readDraft, readDraftState, writeDraft } from "@/core/state/drafts.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { WorkbenchShell } from "@/features/workbench/index.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flush, flushLazy, flushUntil } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap } from "../helpers/fixtures.ts";
import { App } from "@/app/App.tsx";
import { rewriteLegacyAttachmentImages } from "@/core/markdown/refs.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";

describe("Fenced code blocks and embedded deliverable coexistence", () => {
	describe("B6 Console coexistence regressions", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			window.localStorage.clear();
			window.sessionStorage.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			vi.restoreAllMocks();
		});

		it(
			"B6.1: renders fenced code blocks and ![[deliverables/.../*.html|Title]] interactive HTML " +
				"deliverables in IssueDetailPane while populating issue reply drafts via leafBridge choices",
			async () => {
			const now = Date.UTC(2026, 11, 12, 12, 0, 0);
			const htmlPath = "deliverables/I3545/decision-review.html";
			const htmlTab: WireArtifactTab = { id: `path:${htmlPath}`, kind: "html", label: "方案评审交互稿", path: htmlPath };
			const issueSummary = {
				id: "I3545",
				title: "HTML 交付物草稿点选验收",
				state: "open" as const,
				status: "doing",
				priority: 1,
				assigneeId: "agent1",
				updatedAt: now,
				hasArtifacts: true,
				artifactCount: 1,
				artifactTabs: [htmlTab],
				sources: [],
			};
			const store = new SyncStore();
			store.hydrate(makeBootstrap({
				epoch: "e-b61",
				seq: 1,
				serverTime: now,
				actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now }],
				openIssues: [issueSummary],
			}));
			const cache = new ColdCache();
			const issueBody = [
				"请审阅下方配置片段并在交互式交付物中点选方案：",
				"",
				"```json",
				'{"mode":"wal","sync":"NORMAL"}',
				"```",
				"",
				`![[${htmlPath}|方案评审交互稿]]`,
			].join("\n");
			const fetchImpl: typeof fetch = vi.fn(async (input) => {
				const url = String(input);
				if (url.includes("/api/issues/I3545")) {
					return jsonRes({ ...issueSummary, body: issueBody, replies: [] });
				}
				return jsonRes({ ok: true });
			});
			const onRefClick = vi.fn();

			act(() => {
				root.render(
					<>
						<IssueDetailPane issueId="I3545" store={store} cache={cache} fetchImpl={fetchImpl} onRefClick={onRefClick} />
						<ChatPane issueId="I3545" selectedIssue={issueSummary} store={store} cache={cache} fetchImpl={fetchImpl} />
					</>,
				);
			});
			await flushUntil(() => container.querySelector(`[data-ref-embed-card="${htmlPath}"]`) !== null);

			const codeEl = container.querySelector("[data-issue-body] pre code");
			expect(codeEl?.textContent).toContain('"mode":"wal"');
			const embedCard = container.querySelector<HTMLElement>(`[data-ref-embed-card="${htmlPath}"]`)!;
			expect(embedCard.textContent).toContain("方案评审交互稿");
			act(() => embedCard.querySelector<HTMLButtonElement>('[data-ref-action="open-pane"]')?.click());
			expect(onRefClick).toHaveBeenCalledWith(htmlPath);

			const draftKey = draftKeyForIssue("I3545");
			act(() => {
				const res = injectArtifactDraft(
					{ draftId: "d-3545-1", createdAt: now, mode: "toggle", itemId: "plan-wal",
						text: "采用方案 A：SQLite WAL 增量同步", group: "storage", frameId: "frame-3545" },
					draftKey,
				);
				expect(res.ok).toBe(true);
			});
			await flush();

			const composer = container.querySelector<HTMLTextAreaElement>("[data-chat-pane] textarea")!;
			expect(composer.value).toContain("采用方案 A：SQLite WAL 增量同步");
			expect(readDraftState(draftKey).choices).toEqual([
				expect.objectContaining({ itemId: "plan-wal", group: "storage", text: "采用方案 A：SQLite WAL 增量同步" }),
			]);
		});

		it("B6.2: never auto-opens embedded HTML on select; opens 4-pane only on explicit user click", () => {
			const htmlTab: WireArtifactTab = { id: "path:mac:~/LeafAgent/deliver/decision.html", kind: "html",
				label: "decision.html", path: "deliver/decision.html" };

			const now = Date.UTC(2026, 11, 12, 12, 0, 0);
			const store = new SyncStore();
			const boot: BootstrapResponse = makeBootstrap({
				epoch: "e-b6",
				seq: 1,
				serverTime: now,
				actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now }],
				openIssues: [
					{
						id: "I3545",
						title: "交互拍板迁移单",
						state: "open",
						priority: 1,
						assigneeId: "user",
						updatedAt: now,
						hasArtifacts: true,
						artifactCount: 1,
						artifactTabs: [htmlTab],
						sources: [],
					},
				],
			});
			store.hydrate(boot);

			let openHtmlTab: (() => void) | null = null;
			act(() => {
				root.render(
					<WorkbenchShell
						store={store}
						viewportWidth={1440}
						defaultSelectedIssueId="I3545"
						issueDetailPanel={(ctx) => {
							openHtmlTab = () => ctx.openArtifactTab(htmlTab);
							return <div data-detail={ctx.selectedIssueId ?? ""} />;
						}}
						artifactsPanel={(ctx) => <div data-active-tab={ctx.activeArtifactTab?.id ?? ""} />}
						chatPanel={<div />}
					/>,
				);
			});

			const shell = () => container.querySelector("[data-workbench-shell]");
			// Embedded HTML artifact alone stays on the issue (no automatic pop-open)
			expect(shell()?.getAttribute("data-artifacts-open")).toBe("false");

			// Explicit user click activates the HTML deliverable
			act(() => {
				openHtmlTab?.();
			});

			expect(shell()?.getAttribute("data-artifacts-open")).toBe("true");
			expect(container.querySelector(`[data-active-tab="${htmlTab.id}"]`)).not.toBeNull();

			// Return to issue detail
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-tab-id='issue']")?.click();
			});
			expect(shell()?.getAttribute("data-artifacts-open")).toBe("false");
		});

		it(
			"B6.4: preserves secret-scrubbed drafts in ephemeral memory across leafBridge setDraft/" +
				"toggleDraftItem while keeping localStorage 100% zero-secret",
			() => {
			const key = draftKeyForIssue("I3545-draft");
			try {
				const userSecretDraft = "我补充了备注 sk-proj-" + "abcdefghijklmnop123456";
				expect(writeDraft(key, userSecretDraft)).toBe(false);
				expect(window.localStorage.getItem(key)).toBeNull();
				expect(JSON.stringify(window.localStorage)).not.toContain("sk-proj-");
				expect(readDraft(key)).toBe(userSecretDraft);

				// leafBridge.setDraft (injectComposerDraft) appends to the in-memory draft instead of wiping user's text!
				const injected = injectComposerDraft(key, "选择方案：SQLite WAL", "replace_block", "frame-a");
				expect(injected.draft).toBe(`${userSecretDraft}\n\n选择方案：SQLite WAL`);
				expect(readDraft(key)).toBe(`${userSecretDraft}\n\n选择方案：SQLite WAL`);
				expect(window.localStorage.getItem(key)).toBeNull();

				// leafBridge.toggleDraftItem also preserves the user's in-memory text without leaking to localStorage
				const toggledOn = toggleComposerDraftItem(key, "item-1", "附加项：开启备份", "frame-b");
				expect(toggledOn.draft).toContain(userSecretDraft);
				expect(toggledOn.draft).toContain("附加项：开启备份");
				expect(window.localStorage.getItem(key)).toBeNull();

				const toggledOff = toggleComposerDraftItem(key, "item-1", "附加项：开启备份", "frame-b");
				expect(toggledOff.draft).toBe(`${userSecretDraft}\n\n选择方案：SQLite WAL`);
				expect(window.localStorage.getItem(key)).toBeNull();

				// Replacing with safe text clears memoryScrubbedDrafts and persists to localStorage
				expect(writeDraft(key, "已移除明文密钥的普通草稿")).toBe(true);
				expect(window.localStorage.getItem(key)).toBe("已移除明文密钥的普通草稿");
				expect(readDraft(key)).toBe("已移除明文密钥的普通草稿");

				// Re-trigger secret scrub, then clearDraft clears BOTH memory and localStorage
				expect(writeDraft(key, userSecretDraft)).toBe(false);
				expect(readDraft(key)).toBe(userSecretDraft);
				clearDraft(key);
				expect(readDraft(key)).toBe("");
				expect(window.localStorage.getItem(key)).toBeNull();
			} finally {
				clearDraft(key);
			}
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("Historical attachment link rewrite and /chat previews", () => {
	function makeChatBootstrap(): BootstrapResponse {
		const now = Date.UTC(2026, 11, 13, 4, 0, 0);
		return {
			epoch: "ep-i3549",
			minSeq: 1,
			seq: 20,
			serverTime: now,
			build: "test",
			actors: [
				{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now },
			],
			openIssues: [
				{
					id: "I3549",
					title: "飞书入站图片与对话交付物预览修复",
					state: "in_progress",
					priority: 0,
					assigneeId: "user",
					updatedAt: now - 2_000,
					hasArtifacts: true,
					artifactCount: 1,
					artifactTabs: [{ id: "tab-1", kind: "md", label: "i3549-report.md", path: "/tmp/example-workspace/deliver/i3549-report.md" }],
					sources: [],
				},
			],
			issueDeps: [],
			recentMessages: [
				{
					id: "msg-feishu-hist-1",
					threadId: "main",
					role: "user",
					senderId: "user",
					text: "[image: img_v3_02k8_shot.webp] (/var/lib/leaf/attachments/om_81956_img_v3_02k8_shot.webp)",
					createdAt: now - 4_000,
				},
				{
					id: "msg-report-1",
					threadId: "main",
					role: "assistant",
					senderId: "root",
					senderName: "Leaf Agent",
					issueId: null,
					text: "工单报告已生成：\n\n![[/tmp/example-workspace/deliver/i3549-report.md]]",
					createdAt: now - 1_000,
				},
			],
			unreadRepliesCount: 0,
		};
	}

	describe("Console historical attachment image rewrite & /chat artifact preview", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			window.localStorage.clear();
			window.sessionStorage.clear();
			window.history.replaceState(null, "", "/");
			Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			vi.restoreAllMocks();
		});

		it(
			"rewrites historical POSIX & Windows [image: name] (<dir>/attachments/<safeFile>) into " +
				"Markdown images while skipping fences, inline code, and unsafe paths",
			() => {
			const source = [
				"历史飞书实拍 POSIX：",
				"[image: owner_v1.webp] (/var/lib/leaf/attachments/om_81956_owner.webp)",
				"历史飞书实拍 Windows：",
				"[image: win_cap.jpeg] (C:\\Users\\owner\\LeafAgent\\attachments\\om_win_cap.jpeg)",
				"行内代码必须原样保留：`[image: code.png] (/var/lib/leaf/attachments/om_code.png)` 与 ``[image: dbl.png] " +
					"(/var/lib/leaf/attachments/om_dbl.png)``。",
				"未闭合反引号与多层反引号包裹：",
				"Use `` or `[image: a.png] (/var/lib/leaf/attachments/a.png)` in docs",
				"Use ``` or `[image: b.png] (/var/lib/leaf/attachments/b.png)` in docs",
				"Wrapped: `` `[image: c.png] (/var/lib/leaf/attachments/c.png)` ``",
				"跨括号正文不得误匹配：",
				"[image: missing] — see [doc] (/var/lib/leaf/attachments/a.png)",
				"非图片与危险路径必须拒绝：",
				"[file: doc.pdf] (/var/lib/leaf/attachments/om_doc.pdf)",
				"[image: xss.svg] (/var/lib/leaf/attachments/om_xss.svg)",
				"[image: hidden.png] (/var/lib/leaf/attachments/.hidden.png)",
				"[image: escape.png] (/var/lib/leaf/attachments/../escape.png)",
				"[image: wrong_dir.png] (/var/lib/leaf/my_attachments/om_wrong.png)",
				"```md",
				"[image: fenced.png] (/var/lib/leaf/attachments/om_fenced.png)",
				"```",
				"~~~",
				"[image: tilde_fenced.gif] (D:\\leaf\\attachments\\om_tilde.gif)",
				"~~~",
			].join("\n");

			const rewritten = rewriteLegacyAttachmentImages(source);
			expect(rewritten).toContain("![owner_v1.webp](/api/attachments/om_81956_owner.webp)");
			expect(rewritten).toContain("![win_cap.jpeg](/api/attachments/om_win_cap.jpeg)");
			expect(rewritten).toContain("`[image: code.png] (/var/lib/leaf/attachments/om_code.png)`");
			expect(rewritten).toContain("``[image: dbl.png] (/var/lib/leaf/attachments/om_dbl.png)``");
			expect(rewritten).toContain("Use `` or `[image: a.png] (/var/lib/leaf/attachments/a.png)` in docs");
			expect(rewritten).toContain("Use ``` or `[image: b.png] (/var/lib/leaf/attachments/b.png)` in docs");
			expect(rewritten).toContain("Wrapped: `` `[image: c.png] (/var/lib/leaf/attachments/c.png)` ``");
			expect(rewritten).toContain("[image: missing] — see [doc] (/var/lib/leaf/attachments/a.png)");
			expect(rewritten).not.toContain("/api/attachments/a.png");
			expect(rewritten).not.toContain("/api/attachments/b.png");
			expect(rewritten).not.toContain("/api/attachments/c.png");
			expect(rewritten).not.toContain("/api/attachments/om_code.png");
			expect(rewritten).not.toContain("/api/attachments/om_dbl.png");
			expect(rewritten).not.toContain("/api/attachments/om_doc.pdf");
			expect(rewritten).not.toContain("/api/attachments/om_xss.svg");
			expect(rewritten).not.toContain("/api/attachments/.hidden.png");
			expect(rewritten).not.toContain("/api/attachments/escape.png");
			expect(rewritten).not.toContain("/api/attachments/om_wrong.png");
			expect(rewritten).not.toContain("/api/attachments/om_fenced.png");
			expect(rewritten).not.toContain("/api/attachments/om_tilde.gif");

			act(() => {
				root.render(<MarkdownView source={source} />);
			});

			const imgs = [...container.querySelectorAll<HTMLImageElement>("img")];
			expect(imgs.map((img) => ({ src: img.getAttribute("src"), alt: img.getAttribute("alt") }))).toEqual([
				{ src: "/api/attachments/om_81956_owner.webp", alt: "owner_v1.webp" },
				{ src: "/api/attachments/om_win_cap.jpeg", alt: "win_cap.jpeg" },
			]);

			const codeTexts = [...container.querySelectorAll("code")].map((el) => el.textContent ?? "");
			expect(codeTexts.some((t) => t.includes("[image: code.png]"))).toBe(true);
			expect(codeTexts.some((t) => t.includes("[image: fenced.png]"))).toBe(true);
			expect(codeTexts.some((t) => t.includes("[image: tilde_fenced.gif]"))).toBe(true);
		});

		it("renders context-aware '收起预览' when ArtifactsPane has no issueId and preserves '返回工单' when issueId is present",
			async () => {
			const fetchImpl = vi.fn(async () => new Response("# Standalone\n\nBody.", {
				status: 200 })) as unknown as typeof fetch;
			const onReturn = vi.fn();

			act(() => {
				root.render(
					<ArtifactsPane
						tabs={[{ id: "t-chat", kind: "md", label: "summary.md", path: "/tmp/example-workspace/deliver/summary.md" }]}
						activeTabId="t-chat"
						fetchImpl={fetchImpl}
						onReturnToIssue={onReturn}
					/>,
				);
			});
			const standaloneBtn = container.querySelector<HTMLButtonElement>("[data-artifacts-return-issue]");
			expect(standaloneBtn).not.toBeNull();
			expect(standaloneBtn?.textContent).toBe("收起预览");
			expect(standaloneBtn?.getAttribute("aria-label")).toBe("收起预览");

			act(() => {
				root.render(
					<ArtifactsPane
						issueId="I3549"
						tabs={[{ id: "t-issue", kind: "md", label: "summary.md", path: "/tmp/example-workspace/deliver/summary.md" }]}
						activeTabId="t-issue"
						fetchImpl={fetchImpl}
						onReturnToIssue={onReturn}
					/>,
				);
			});
			const issueBtn = container.querySelector<HTMLButtonElement>("[data-artifacts-return-issue]");
			expect(issueBtn).not.toBeNull();
			expect(issueBtn?.textContent).toContain("返回工单");
			expect(issueBtn?.textContent).not.toContain("I3549");
		});

		it(
			"renders historical attachment images and opens deliverable cards in the main workbench for /" +
				"chat/root with Escape & close",
			async () => {
			window.history.replaceState(null, "", "/chat/root");
			vi.spyOn(syncEngine, "start").mockImplementation(() => {});
			vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
			vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.includes("/api/deliverables/")) {
					return new Response(
						JSON.stringify({
							kind: "markdown",
							name: "i3549-report.md",
							path: "/tmp/example-workspace/deliver/i3549-report.md",
							text: "# I3549 交付物预览正文\n\n侧栏预览加载成功。",
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ ok: true, messages: [], hasMore: false }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			});

			coldCache.clear();
			syncStore.reset();
			syncStore.hydrate(makeChatBootstrap());
			syncStore.setAuthState({ checked: true, authenticated: true });

			act(() => {
				root.render(<App />);
			});

			expect(window.location.pathname).toBe("/chat");
			expect(container.querySelector("[data-conversations-page]")).toBeNull();
			await flushLazy(() => container.querySelector('img[src="/api/attachments/om_81956_img_v3_02k8_shot.webp"]') !==
				null);

			// 1. Historical Feishu image renders as a real <img> in /chat
			const chatImg = container.querySelector<HTMLImageElement>(
				'img[src="/api/attachments/om_81956_img_v3_02k8_shot.webp"]');
			expect(chatImg).not.toBeNull();
			expect(chatImg?.getAttribute("alt")).toBe("img_v3_02k8_shot.webp");

			// 2. Clicking the embedded deliverable card in /chat opens the side preview drawer
			expect(container.querySelector("[data-pane=artifacts] [data-artifacts-pane]")).toBeNull();
			const openBtn = container.querySelector<HTMLButtonElement>(
				'[data-ref-action="open-pane"][data-ref-target="/tmp/example-workspace/deliver/i3549-report.md"]');
			expect(openBtn).not.toBeNull();
			act(() => {
				openBtn!.click();
			});

			await flushLazy(() => container.querySelector("[data-pane=artifacts] [data-artifacts-pane]") !== null);
			expect(container.querySelector("[data-pane=artifacts] [data-artifacts-pane]")).not.toBeNull();
			const closeBtn = container.querySelector<HTMLButtonElement>("[data-artifacts-close]");
			expect(closeBtn?.getAttribute("aria-label")).toBe("关闭交付物阅览窗");

			// 3. Fullscreen toggle -> Escape exits fullscreen first -> close button dismisses preview
			const domToggle = container.querySelector<HTMLButtonElement>(
				"[data-pane=artifacts] [data-artifacts-pane] [data-dominant-toggle]");
			expect(domToggle).not.toBeNull();
			act(() => {
				domToggle!.click();
			});
			expect(container.querySelector("[data-pane=artifacts] [data-artifacts-pane]")?.getAttribute(
				"data-dominant")).toBe("true");

			act(() => {
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
			});
			expect(container.querySelector("[data-pane=artifacts] [data-artifacts-pane]")?.getAttribute(
				"data-dominant")).toBe("false");

			act(() => {
				closeBtn!.click();
			});
			expect(container.querySelector("[data-pane=artifacts] [data-artifacts-pane]")).toBeNull();

			// History may still point at a worker that no longer exists.
			act(() => {
				window.history.pushState(null, "", "/chat/removed-worker");
				window.dispatchEvent(new PopStateEvent("popstate"));
			});
			expect(window.location.pathname).toBe("/chat");
			expect(container.querySelector("[data-chat-page-shell]")).toBeNull();
			expect(container.querySelector("[data-inbox-main-chat]")?.getAttribute("data-active")).toBe("true");
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

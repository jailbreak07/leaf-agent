// @vitest-environment jsdom
import type { WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import {
	appendDraftAttachments,
	clearDraftAttachments,
	readDraftAttachments,
	readDraftQuote,
	removeDraftAttachment,
	writeDraftQuote,
} from "@/core/state/draft-attachments.ts";
import { clearDraft, draftKeyForIssue, draftKeyForThread, readDraft, writeDraft } from "@/core/state/drafts.ts";
import { clearLocalBlobCache } from "@/core/state/local-blob-cache.ts";
import { classifyIssue } from "@/core/state/issue-classify.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import type { SyncStore } from "@/data/sync-store.ts";
import {
	allStyleRules,
	findStyleRule,
	findStyleRuleWithPart,
	loadConsoleCss,
	mediaStyleRules,
	mountStylesheet,
	topLevelStyleRules,
} from "../helpers/cssom.ts";
import { railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";
import { ChatPane, type ChatSendPayload } from "@/features/chat/ChatPane.tsx";
import { restoreDraft } from "@/features/chat/chat-helpers.ts";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setTextareaValue } from "../helpers/dom.ts";
import { makeIssue as makeIssueBase, makeStore as makeStoreBase } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 17, 11, 24, 0);

function makeIssue(id: string, title: string): WireIssueSummary {
	return makeIssueBase({
		id,
		title,
		status: "doing",
		state: "doing",
		priority: 1,
		assigneeId: "agent1",
		updatedAt: NOW - 1_000,
	});
}

function makeStore(issues: WireIssueSummary[] = [], recentMessages: WireMessage[] = []): SyncStore {
	return makeStoreBase({
		epoch: "ep-i3730",
		serverTime: NOW,
		actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues: issues,
		recentMessages,
	});
}

describe("Console UI Regressions", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		sessionStorage.clear();
		clearLocalBlobCache();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.restoreAllMocks();
		localStorage.clear();
		sessionStorage.clear();
		clearLocalBlobCache();
	});

	describe("1. CSS Grid / Flex horizontal overflow invariants", () => {
		let styleEl: HTMLStyleElement;
		beforeEach(() => {
			styleEl = mountStylesheet(loadConsoleCss("base.css"));
		});
		afterEach(() => {
			styleEl.remove();
		});

		it("explicitly constrains .inbox-rail grid column width and child min-width in base.css", () => {
			const rules = topLevelStyleRules(styleEl);
			const railRule = findStyleRule(rules, ".inbox-rail");
			expect(railRule?.style.display).toBe("grid");
			expect(railRule?.style.gridTemplateColumns).toMatch(/minmax\(0(?:px)?,\s*1fr\)/);
			expect(railRule?.style.minWidth).toMatch(/^0(?:px)?$/);
			expect(findStyleRule(rules, ".inbox-rail > *")?.style.minWidth).toMatch(/^0(?:px)?$/);
		});

		it("has zero unguarded display: grid rules without grid-template-columns in base.css", () => {
			const unguarded = allStyleRules(styleEl)
				.filter((r) => r.style.display === "grid" && !r.style.gridTemplateColumns)
				.map((r) => r.selectorText);
			expect(unguarded).toEqual([]);
		});

		it("keeps the same header and main-chat height when folding, with centered footer rows", () => {
			const rules = topLevelStyleRules(styleEl);
			expect(findStyleRule(rules, ":root")?.style.getPropertyValue("--rail-head").trim()).toBe("56px");
			const expanded = findStyleRule(rules, ".inbox-rail");
			expect(expanded?.style.gridTemplateRows).toMatch(/^var\(--rail-head\) auto var\(--rail-head\) /);
			const rail = findStyleRule(rules, '.inbox-rail[data-inbox-collapsed="true"]');
			expect(rail?.style.getPropertyValue("--rail-head")).toBe("");
			expect(rail?.style.gridTemplateRows).toBe("repeat(2, var(--rail-head)) var(--rail-list) auto");
			const mainRule = findStyleRuleWithPart(rules, '.inbox-rail[data-inbox-collapsed="true"] .main-slot');
			expect(mainRule?.style.gridTemplateColumns).toMatch(/minmax\(0(?:px)?,\s*1fr\)/);
			expect(mainRule?.style.placeItems || mainRule?.style.alignItems).toContain("center");

			const footRule = findStyleRule(rules, '.inbox-rail[data-inbox-collapsed="true"] .sb-foot');
			expect(footRule?.style.gridTemplateColumns).toMatch(/minmax\(0(?:px)?,\s*1fr\)/);
			expect(footRule?.style.placeItems).toBe("center");
			expect(footRule?.style.gridAutoRows).toBe("var(--rail-head)");
		});

		it(
			"scopes .mobile-composer textarea 16px override strictly inside @media (max-width: 767.98px) " +
				"and uses text-body on desktop",
			() => {
			const mobileRules = mediaStyleRules(styleEl, "max-width:767.98px");
			const mobileTextareaRule = findStyleRule(mobileRules, ".mobile-composer textarea");
			expect(mobileTextareaRule?.style.fontSize).toBe("16px");
			// Outside mobile media query, zero .mobile-composer rules may leak globally to desktop
			expect(topLevelStyleRules(styleEl).some((r) => r.selectorText.includes(".mobile-composer"))).toBe(false);

			// Rendered ChatComposer textarea uses text-body (var(--size-body)) on desktop and max-md:text-[16px] on mobile
			const store = makeStore();
			act(() => {
				root.render(<ChatPane store={store} issueId={null} undoWindowMs={0} />);
			});
			const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
			expect(textarea).not.toBeNull();
			expect(textarea?.className).toContain("text-body");
			expect(textarea?.className).toContain("max-md:text-[16px]");
			expect(textarea?.className).not.toContain("text-[14px]");
		});
	});

	describe("2. Composer attachment draft persistence across unmount, route switch, and draftKey switch", () => {
		it("persists ready attachments per draftKey and drops uploading/blob-only entries cleanly on write and restore",
			() => {
			const mainKey = draftKeyForThread("main");
			const issueKey = draftKeyForIssue("I3730");

			// Writing mixed entries drops uploading:true and blob: URLs
			appendDraftAttachments(mainKey, [
				{ id: "att-ready", kind: "image", name: "shot.png", url: "/api/images/img-1", mime: "image/png", size: 2048 },
				{ id: "att-inflight", kind: "image", name: "pending.png", url: "/api/images/img-2", uploading: true },
				{ id: "att-blob", kind: "image", name: "local.png", url: "blob:http://localhost/abc-123" },
			]);
			expect(readDraftAttachments(mainKey)).toEqual([
				{ id: "att-ready", kind: "image", name: "shot.png", url: "/api/images/img-1", mime: "image/png", size: 2048 },
			]);

			// Isolated per draftKey
			appendDraftAttachments(issueKey, [
				{ id: "att-pdf", kind: "file", name: "spec.pdf", url: "/api/files/f-1", mime: "application/pdf", size: 4096 },
			]);
			expect(readDraftAttachments(issueKey)).toHaveLength(1);
			expect(readDraftAttachments(mainKey)).toHaveLength(1);

			// Corrupt / stale localStorage entries (uploading:true or blob: URL) are stripped on restore
			localStorage.setItem(
				`leaf:draft-att:${mainKey}`,
				JSON.stringify([
					{ id: "att-stale-upload", kind: "image", name: "u.png", url: "/api/images/u", uploading: true },
					{ id: "att-stale-blob", kind: "image", name: "b.png", url: "blob:https://example.com/1" },
					{ id: "att-good", kind: "image", name: "good.png", url: "/api/images/good", mime: "image/png", size: 512 },
				]),
			);
			expect(readDraftAttachments(mainKey)).toEqual([
				{ id: "att-good", kind: "image", name: "good.png", url: "/api/images/good", mime: "image/png", size: 512 },
			]);

			// Remove & clear clean up storage
			removeDraftAttachment(mainKey, "att-good");
			expect(readDraftAttachments(mainKey)).toEqual([]);
			clearDraftAttachments(issueKey);
			expect(readDraftAttachments(issueKey)).toEqual([]);
		});

		it(
			"survives QuotaExceededError on write and sanitize-rewrite without silent data loss, and " +
				"clear returns false when storage unavailable",
			() => {
			const key = draftKeyForIssue("I3730");
			const storageKey = `leaf:draft-att:${key}`;

			// 1. Seed storage with attachment A, then simulate QuotaExceededError when appending B
			expect(appendDraftAttachments(key, [
				{ id: "att-a", kind: "file", name: "a.txt", url: "/api/files/a" },
			])).toBe(true);
			const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
				throw new DOMException("quota exceeded", "QuotaExceededError");
			});
			expect(appendDraftAttachments(key, [
				{ id: "att-b", kind: "file", name: "b.txt", url: "/api/files/b" },
			])).toBe(false);
			// Next read MUST return [A, B] from memory fallback instead of stale [A] from localStorage!
			expect(readDraftAttachments(key).map((a) => a.id)).toEqual(["att-a", "att-b"]);
			setItemSpy.mockRestore();

			// Clean up mem & seed raw dirty JSON in localStorage to test sanitize-rewrite QuotaExceededError
			expect(clearDraftAttachments(key)).toBe(true);
			localStorage.setItem(
				storageKey,
				JSON.stringify([
					{ id: "att-uploading", kind: "image", name: "u.png", url: "/api/images/u", uploading: true },
					{ id: "att-keep", kind: "image", name: "keep.png", url: "/api/images/keep" },
				]),
			);
			const rewriteSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
				throw new DOMException("quota exceeded", "QuotaExceededError");
			});
			const sanitized = readDraftAttachments(key);
			expect(sanitized).toEqual([{ id: "att-keep", kind: "image", name: "keep.png", url: "/api/images/keep" }]);
			rewriteSpy.mockRestore();

			// 3. clear() returns false when localStorage is unavailable
			const desc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
			Object.defineProperty(globalThis, "localStorage", { value: undefined, configurable: true });
			try {
				expect(clearDraftAttachments(key)).toBe(false);
			} finally {
				if (desc) Object.defineProperty(globalThis, "localStorage", desc);
			}
		});

		it("does not resurrect a cancelled in-flight upload and persists mid-upload draftKey switch to originDraftKey",
			async () => {
			const issueA = makeIssue("I3730", "源工单");
			const issueB = makeIssue("I3731", "切换目标工单");
			const store = makeStore([issueA, issueB]);

			const pendingResolvers: Array<(resp: Response) => void> = [];
			const prevFetch = globalThis.fetch;
			globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
				if ((init?.method ?? "GET").toUpperCase() === "GET" && /^\/api\/issues\/[^/]+$/.test(String(input))) {
					return Promise.resolve(new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200,
						headers: { "Content-Type": "application/json" } }));
				}
				return new Promise<Response>((resolve) => {
					pendingResolvers.push(resolve);
				});
			}) as unknown as typeof fetch;

			try {
				// (a) Cancel an in-flight upload -> resolving later MUST NOT resurrect it
				act(() => {
					root.render(<ChatPane store={store} selectedIssue={issueA} issueId="I3730" undoWindowMs={0} />);
				});
				const fileInputA = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
				const cancelFile = new File(["cancel-me"], "cancel.txt", { type: "text/plain" });
				Object.defineProperty(fileInputA, "files", { value: [cancelFile], configurable: true });
				act(() => {
					fileInputA.dispatchEvent(new Event("change", { bubbles: true }));
				});
				expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(1);
				const removeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="移除附件 cancel.txt"]')!;
				act(() => removeBtn.click());
				expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);

				await act(async () => {
					pendingResolvers.shift()!(
						new Response(JSON.stringify({ url: "/api/files/cancelled-1", name: "cancel.txt" }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						}),
					);
					await Promise.resolve();
					await Promise.resolve();
				});
				expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);
				expect(readDraftAttachments(draftKeyForIssue("I3730"))).toEqual([]);

				// (b) Switch draftKey mid-upload WITHOUT cancelling -> persists to originDraftKey, never leaks into new draftKey
				const switchFile = new File(["keep-me"], "keep.txt", { type: "text/plain" });
				Object.defineProperty(fileInputA, "files", { value: [switchFile], configurable: true });
				act(() => {
					fileInputA.dispatchEvent(new Event("change", { bubbles: true }));
				});
				expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(1);

				// Switch to before upload completes
				act(() => {
					root.render(<ChatPane store={store} selectedIssue={issueB} issueId="I3731" undoWindowMs={0} />);
				});
				expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);

				// Upload resolves while viewing
				await act(async () => {
					pendingResolvers.shift()!(
						new Response(JSON.stringify({ url: "/api/files/kept-2", name: "keep.txt" }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						}),
					);
					await Promise.resolve();
					await Promise.resolve();
				});
				// MUST NOT receive the attachment
				expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);
				expect(readDraftAttachments(draftKeyForIssue("I3731"))).toEqual([]);
				// MUST retain it
				expect(readDraftAttachments(draftKeyForIssue("I3730"))).toHaveLength(1);
				expect(readDraftAttachments(draftKeyForIssue("I3730"))[0]?.name).toBe("keep.txt");

				// Returning to shows the persisted attachment
				act(() => {
					root.render(<ChatPane store={store} selectedIssue={issueA} issueId="I3730" undoWindowMs={0} />);
				});
				expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(1);
				expect(container.textContent).toContain("keep.txt");
			} finally {
				globalThis.fetch = prevFetch;
			}
		});

		it("restores activeQuote on failed send and never prepends a stray newline on attachment-only restoreDraft",
			async () => {
			const key = draftKeyForIssue("I3730");
			const attachment = { id: "att-only", kind: "file" as const, name: "report.pdf", url: "/api/files/r1" };
			const quote = { scopeKey: key, sourceMessageId: "m-1", authorLabel: "Agent", excerpt: "被引用摘要" };
			writeDraft(key, "用户新输入内容");
			restoreDraft(key, "", [attachment], quote);
			expect(readDraft(key)).toBe("用户新输入内容");
			expect(readDraftAttachments(key)).toEqual([]);
			expect(readDraftQuote(key)).toBeNull();

			clearDraft(key);
			restoreDraft(key, "", [attachment], quote);
			expect(readDraft(key)).toBe("");
			expect(readDraftAttachments(key).map((a) => a.id)).toEqual(["att-only"]);
			expect(readDraftQuote(key)?.sourceMessageId).toBe("m-1");

			// End-to-end failed send in ChatPane restores quote alongside draft & attachments
			clearDraft(key);
			clearDraftAttachments(key);
			writeDraftQuote(key, { scopeKey: key, sourceMessageId: "m-quote", authorLabel: "Agent", excerpt: "失败需恢复引用" });
			const issueA = makeIssue("I3730", "引用恢复验证");
			const store = makeStore([issueA]);
			act(() => {
				root.render(
					<ChatPane
						store={store}
						selectedIssue={issueA}
						issueId="I3730"
						undoWindowMs={0}
						onSendMessage={async () => { throw new Error("network boom"); }}
					/>,
				);
			});
			act(() => setTextareaValue(container.querySelector<HTMLTextAreaElement>("textarea")!, "附带引用的消息"));
			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(readDraft(key)).toBe("附带引用的消息");
			expect(readDraftQuote(key)?.sourceMessageId).toBe("m-quote");
		});

		it(
			"preserves text + uploaded attachments in ChatPane across unmount/remount and draftKey switches, and clears on send",
			async () => {
			const issueA = makeIssue("I3730", "Console UI 缺陷修复");
			const issueB = makeIssue("I3731", "其他工单");
			const store = makeStore([issueA, issueB]);
			const sentPayloads: ChatSendPayload[] = [];
			let uploadSeq = 0;

			const prevFetch = globalThis.fetch;
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				uploadSeq += 1;
				if (url === "/api/images") {
					return new Response(JSON.stringify({ url: `/api/images/img-${uploadSeq}`, name: "shot.png" }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "/api/files") {
					return new Response(JSON.stringify({ url: `/api/files/file-${uploadSeq}`, name: "notes.txt" }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}) as unknown as typeof fetch;

			try {
				// 1. Main chat: type text + upload an image
				act(() => {
					root.render(
						<ChatPane
							store={store}
							issueId={null}
							undoWindowMs={0}
							onSendMessage={async (p) => { sentPayloads.push(p); }}
						/>,
					);
				});
				const mainTextarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
				act(() => setTextareaValue(mainTextarea, "主对话未发草稿"));

				const mainFileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
				const imgFile = new File(["png-bytes"], "main-shot.png", { type: "image/png" });
				Object.defineProperty(mainFileInput, "files", { value: [imgFile], configurable: true });
				await act(async () => {
					mainFileInput.dispatchEvent(new Event("change", { bubbles: true }));
					await Promise.resolve();
					await Promise.resolve();
				});
				expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(1);
				expect(container.textContent).toContain("main-shot.png");

				// 2. Simulate navigating away to /board or /deliverables (full unmount) and returning
				act(() => root.unmount());
				root = createRoot(container);
				act(() => {
					root.render(
						<ChatPane
							store={store}
							issueId={null}
							undoWindowMs={0}
							onSendMessage={async (p) => { sentPayloads.push(p); }}
						/>,
					);
				});
				expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("主对话未发草稿");
				expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(1);
				expect(container.textContent).toContain("main-shot.png");

				// 3. Switch to issue -> isolated draft; type text + upload file
				act(() => {
					root.render(
						<ChatPane
							store={store}
							selectedIssue={issueA}
							issueId="I3730"
							undoWindowMs={0}
							onSendMessage={async (p) => { sentPayloads.push(p); }}
						/>,
					);
				});
				expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);
				act(() => setTextareaValue(container.querySelector<HTMLTextAreaElement>("textarea")!, "工单附件说明"));
				const issueFileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
				const txtFile = new File(["hello"], "notes.txt", { type: "text/plain" });
				Object.defineProperty(issueFileInput, "files", { value: [txtFile], configurable: true });
				await act(async () => {
					issueFileInput.dispatchEvent(new Event("change", { bubbles: true }));
					await Promise.resolve();
					await Promise.resolve();
				});
				expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(1);

				// 4. Switch to (empty) and back to -> both text & file restored
				act(() => {
					root.render(<ChatPane store={store} selectedIssue={issueB} issueId="I3731" undoWindowMs={0} />);
				});
				expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);
				act(() => {
					root.render(
						<ChatPane
							store={store}
							selectedIssue={issueA}
							issueId="I3730"
							undoWindowMs={0}
							onSendMessage={async (p) => { sentPayloads.push(p); }}
						/>,
					);
				});
				expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("工单附件说明");
				expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(1);
				expect(container.textContent).toContain("notes.txt");

				// 5. Send on -> clears both text and persisted attachments; main chat draft remains intact!
				await act(async () => {
					container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
					await Promise.resolve();
					await Promise.resolve();
				});
				expect(sentPayloads).toHaveLength(1);
				expect(sentPayloads[0]!.body).toContain("工单附件说明");
				expect(sentPayloads[0]!.body).toContain("[notes.txt](/api/files/file-2)");
				expect(readDraftAttachments(draftKeyForIssue("I3730"))).toEqual([]);
				expect(readDraft(draftKeyForIssue("I3730"))).toBe("");

				// Main chat still has its text + image untouched!
				expect(readDraft(draftKeyForThread("main"))).toBe("主对话未发草稿");
				expect(readDraftAttachments(draftKeyForThread("main"))).toHaveLength(1);

				// 6. Explicit remove clears persisted attachment in main chat
				act(() => {
					root.render(<ChatPane store={store} issueId={null} undoWindowMs={0} />);
				});
				const removeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="移除附件 main-shot.png"]');
				expect(removeBtn).not.toBeNull();
				act(() => removeBtn!.click());
				expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);
				expect(readDraftAttachments(draftKeyForThread("main"))).toEqual([]);
				clearDraft(draftKeyForThread("main"));
			} finally {
				globalThis.fetch = prevFetch;
			}
		});
	});

	describe("3. Orphan empty TurnTraceBlock suppression in Owner main chat", () => {
		it(
			"suppresses completed orphan internal turns in main chat while preserving live running traces " +
				"and reply-attached traces",
			() => {
			const store = makeStore();
			const lane = new LiveLaneStore();

			// Turn 1: real user-facing reply with attached trace (MUST stay visible)
			lane.push({ actorId: "agent1", turnId: "t-reply-1", kind: "tool_start", toolName: "bash",
				text: "git status", ts: NOW - 60_000 });
			lane.push({ actorId: "agent1", turnId: "t-reply-1", kind: "tool_end", toolName: "bash", ts: NOW - 58_000 });
			lane.push({ actorId: "agent1", turnId: "t-reply-1", kind: "status", text: "completed", ts: NOW - 57_000 });

			// Turn 2: completed internal worker-coordination turn with NO visible reply to Owner (22s, 1 step -> MUST be
			// suppressed!)
			lane.push({ actorId: "agent1", turnId: "t-internal-orphan", kind: "tool_start", toolName: "bash",
				text: "ctx post --to worker1", ts: NOW - 30_000 });
			lane.push({ actorId: "agent1", turnId: "t-internal-orphan", kind: "tool_end", toolName: "bash", ts: NOW - 8_000 });
			lane.push({ actorId: "agent1", turnId: "t-internal-orphan", kind: "status", text: "completed", ts: NOW - 8_000 });
			lane.flushNow();

			const messages: WireMessage[] = [
				{ id: "u-1", threadId: "main", role: "user", senderId: "user", text: "检查一下状态", createdAt: NOW - 65_000 },
				{
					id: "a-1",
					threadId: "main",
					role: "assistant",
					senderId: "agent1",
					senderName: "Leaf Agent",
					text: "状态正常，已同步。",
					createdAt: NOW - 56_000,
					meta: { turnId: "t-reply-1" },
				},
			];

			act(() => {
				root.render(
					<MessageList
						messages={messages}
						activeIssueId={null}
						store={store}
						liveActorId="agent1"
						liveActorRunning={false}
						liveLane={lane}
					/>,
				);
			});

			// Only the reply-attached trace exists; zero orphan "已工作 22s · 1 步" trace row
			const historyTraces = container.querySelectorAll<HTMLElement>('[data-turn-trace="history"]');
			expect(historyTraces).toHaveLength(1);
			expect(historyTraces[0]?.getAttribute("data-turn-trace-id")).toBe("turn:t-reply-1");
			expect(container.querySelector('[data-turn-trace-id="turn:t-internal-orphan"]')).toBeNull();
			expect(container.textContent).not.toContain("22s");
			expect(container.querySelector('[data-message-id="a-1"] [data-turn-trace="history"]')).not.toBeNull();

			// Turn 3: while actor is actively running for Owner's latest message, live trace STILL renders in main chat
			const withTurn3Owner: WireMessage[] = [
				...messages,
				{ id: "inbox:2", seq: 2, threadId: "main", role: "user", senderId: "user", text: "再跑一下测试", createdAt: NOW - 2_500 },
			];
			act(() => {
				lane.push({ actorId: "agent1", turnId: "t-live-now", kind: "status", text: "running", ts: NOW -
					2_000, meta: { mainInputSeq: 2 } });
				lane.push({ actorId: "agent1", turnId: "t-live-now", kind: "tool_start", toolName: "bash",
					text: "npm test", ts: NOW - 1_500, meta: { mainInputSeq: 2 } });
				lane.flushNow();
				root.render(
					<MessageList
						messages={withTurn3Owner}
						activeIssueId={null}
						store={store}
						liveActorId="agent1"
						liveActorRunning={true}
						liveLane={lane}
					/>,
				);
			});
			expect(container.querySelector('[data-turn-trace="live"]')).not.toBeNull();
			expect(container.querySelectorAll<HTMLElement>('[data-turn-trace="history"]')).toHaveLength(1);

			// Once Turn 3 finishes silently with no reply, the live trace disappears and leaves ZERO orphan history trace
			act(() => {
				lane.push({ actorId: "agent1", turnId: "t-live-now", kind: "tool_end", toolName: "bash",
					ts: NOW, meta: { mainInputSeq: 2 } });
				lane.push({ actorId: "agent1", turnId: "t-live-now", kind: "status", text: "completed",
					ts: NOW, meta: { mainInputSeq: 2 } });
				lane.flushNow();
				root.render(
					<MessageList
						messages={withTurn3Owner}
						activeIssueId={null}
						store={store}
						liveActorId="agent1"
						liveActorRunning={false}
						liveLane={lane}
					/>,
				);
			});
			expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
			expect(container.querySelectorAll<HTMLElement>('[data-turn-trace="history"]')).toHaveLength(1);
			expect(container.querySelector('[data-turn-trace-id="turn:t-live-now"]')).toBeNull();
		});

		it(
			"preserves error/failure standalone traces while suppressing historical silent completed and " +
				"stopped ones when not awaiting a reply",
			() => {
			const store = makeStore();
			const lane = new LiveLaneStore();
			const preservedStatuses = ["timeout", "timed_out", "killed", "blocked", "failed", "error"];
			const suppressedHistoricalStatuses = ["completed", "done", "settled", "ok", "idle", "interrupted",
				"aborted", "cancelled", "canceled", "stopped"];
			let offset = 60_000;
			for (const status of [...preservedStatuses, ...suppressedHistoricalStatuses]) {
				const tid = `t-${status}`;
				lane.push({ actorId: "agent1", turnId: tid, kind: "tool_start", toolName: "bash",
					text: `cmd ${status}`, ts: NOW - offset });
				lane.push({ actorId: "agent1", turnId: tid, kind: "tool_end", toolName: "bash", ts: NOW - offset + 500 });
				lane.push({ actorId: "agent1", turnId: tid, kind: "status", text: status, ts: NOW - offset + 600 });
				offset -= 1_000;
			}
			lane.flushNow();

			act(() => {
				root.render(
					<MessageList
						messages={[]}
						activeIssueId={null}
						store={store}
						liveActorId="agent1"
						liveActorRunning={false}
						liveLane={lane}
					/>,
				);
			});

			for (const status of preservedStatuses) {
				expect(container.querySelector(`[data-turn-trace-id="turn:t-${status}"]`)).not.toBeNull();
			}
			for (const status of suppressedHistoricalStatuses) {
				expect(container.querySelector(`[data-turn-trace-id="turn:t-${status}"]`)).toBeNull();
			}
		});
	});

	describe("4. Issue ID visibility in InboxRail and IssueHeaderBar", () => {
		it("keeps the rail metadata clean while retaining a clickable copyable ID badge in IssueHeaderBar",
			async () => {
			const issue: WireIssueSummary = {
				...makeIssue("I3727", "查找工单编号回归验证测试长标题溢出保护"),
				status: "doing",
				state: "open",
				assigneeId: "user",
			};
			const store = makeStore([issue]);
			seedOwnerRail(store, { pending: [railItemFromIssue(issue, { attentionKind: "needs_reply", openRequestCount: 1 })] });

			// 1. The expanded rail keeps the ID out of the metadata row
			act(() => {
				root.render(<InboxRail selectedIssueId="I3727" onSelectIssue={() => {}} store={store} />);
			});
			const row = container.querySelector<HTMLElement>("[data-inbox-item]")!;
			expect(row.textContent).not.toContain(issue.id);
			expect(row.title).toContain(issue.id);
			expect(row.getAttribute("aria-label")).toContain(issue.id);
			const railTitleEl = container.querySelector<HTMLElement>('[data-inbox-title="I3727"]');
			expect(railTitleEl?.textContent).toBe(issue.title);
			expect(railTitleEl?.className).toContain("min-w-0");
			expect(railTitleEl?.className).toContain("truncate");

			// 2. IssueHeaderBar renders clickable badge that copies issueId to clipboard
			const writeText = vi.fn(async () => {});
			const prevClipboard = navigator.clipboard;
			Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
			try {
				act(() => {
					root.render(
						<IssueHeaderBar
							issueId="I3727"
							isModal={false}
							backLabel="收件箱"
							stateMeta={classifyIssue(issue)}
							effectiveIssue={issue}
							store={store}
						/>,
					);
				});
				const headerIdBtn = container.querySelector<HTMLButtonElement>('[data-issue-header-id="I3727"]');
				expect(headerIdBtn).not.toBeNull();
				expect(headerIdBtn?.textContent).toContain("I3727");
				await act(async () => {
					headerIdBtn!.click();
					await Promise.resolve();
				});
				expect(writeText).toHaveBeenCalledWith("I3727");
			} finally {
				Object.defineProperty(navigator, "clipboard", { value: prevClipboard, configurable: true });
			}
		});
	});
});

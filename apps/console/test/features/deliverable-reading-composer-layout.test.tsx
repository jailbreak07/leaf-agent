// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import { resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { clearDraft, draftKeyForIssue, writeDraft } from "@/core/state/drafts.ts";
import { resetReadingMemory } from "@/core/state/reading-memory.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush, flushLazy, setTextareaValue } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const reqUrl = (input: RequestInfo | URL): string => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

function setViewport(width: number, height = 844) {
	Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
	Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
	Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: width });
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

describe("issue previews preserve drafts with the composer only in chat", () => {
	let dom: DomHarness;

	beforeEach(() => {
		dom = createDomHarness();
		localStorage.clear();
		sessionStorage.clear();
		resetWorkspaceDrafts(true);
		resetReadingMemory(true);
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
		clearDraft(draftKeyForIssue("I54701"));
		clearDraft(draftKeyForIssue("I54702"));
		clearDraft(draftKeyForIssue("I54703"));
		resetWorkspaceDrafts(true);
		resetReadingMemory(true);
		coldCache.clear();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("carries mobile HTML choices into the chat tab for typing, image paste and send", async () => {
		setViewport(390, 844);
		const issue = makeIssue({
			id: "I54701",
			title: "移动端交付物阅读即回",
			state: "doing",
			assigneeId: "root",
			hasArtifacts: true,
			artifactCount: 1,
			artifactTabs: [{ id: "tab-html", kind: "html", label: "plan.html", path: "deliverables/I54701/plan.html" }],
		});
		const sentPayloads: Array<Record<string, unknown>> = [];
		const boot = makeBootstrap({ openIssues: [issue] });
		syncStore.hydrate(boot);

		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = reqUrl(input);
			if (url.includes("/api/bootstrap")) return jsonRes(boot);
			if (url.includes("/api/issues/owner-rail")) {
				return jsonRes({ pending: [], recent: [], counts: { pending: 0, pendingNeedsReply: 0, pendingUnread: 0, recent: 0, unread: 0, totalExposed: 0 } });
			}
			if (url.includes("/api/issues/I54701/say")) {
				sentPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return jsonRes({ ok: true, seq: 88, inboxSeq: 88 });
			}
			if (url.includes("/api/images")) {
				return jsonRes({ ok: true, blob: "shot-1", url: "/api/images/shot-1" });
			}
			if (url.includes("/api/issues/I54701")) {
				return jsonRes({
					issue: { ...issue, body: "请审阅方案：\n\n![[deliverables/I54701/plan.html]]" },
					replies: [],
				});
			}
			if (url.includes("/page")) {
				return new Response("<html><body><h1>方案报告</h1></body></html>", { status: 200, headers: { "content-type": "text/html" } });
			}
			return jsonRes({ ok: true });
		}));

		window.history.replaceState(null, "", "/issue/I54701");
		dom.render(<App />);
		await flushLazy(() => dom.container.querySelector('[data-ref-action="open-pane"]') !== null, 10_000);

		act(() => {
			dom.container.querySelector<HTMLButtonElement>('[data-ref-action="open-pane"]')!.click();
		});
		const shell = dom.container.querySelector("[data-workbench-shell]")!;
		expect(shell.getAttribute("data-compact-pane")).toBe("artifacts");
		expect(dom.container.querySelector("textarea")).toBeNull();
		await flushLazy(() => dom.container.querySelector("[data-artifact-html] iframe") !== null);
		const iframe = dom.container.querySelector<HTMLIFrameElement>("[data-artifact-html] iframe")!;
		const { source, key, cap } = connectFrameBridge(iframe);
		act(() => {
			window.dispatchEvent(new MessageEvent("message", {
				source,
				origin: "null",
				data: { leaf: "draft", key, cap, id: "opt-a", mode: "toggle", itemId: "opt-a", text: "采用方案 A" },
			}));
		});
		// A gallery can dispatch a burst of independent picks. Every item must
		// cross the iframe bridge and remain in the controlled composer value.
		for (let i = 1; i <= 20; i++) {
			act(() => {
				window.dispatchEvent(new MessageEvent("message", {
					source,
					origin: "null",
					data: { leaf: "draft", key, cap, id: `opt-${i}`, mode: "toggle", itemId: `opt-${i}`, text: `连续选择 ${i}` },
				}));
			});
		}
		await flush();
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-artifacts-pane] [data-chat-reopen]")!.click(); });
		await flushLazy(() => !!dom.container.querySelector('[data-pane="chat"] textarea'));
		const composerBox = dom.container.querySelector<HTMLElement>('[data-pane="chat"]')!;
		const textarea = composerBox.querySelector<HTMLTextAreaElement>("textarea")!;
		const sendBtn = composerBox.querySelector<HTMLButtonElement>("[data-chat-send]")!;
		expect(textarea.value).toContain("采用方案 A");
		for (let i = 1; i <= 20; i++) expect(textarea.value).toContain(`连续选择 ${i}`);

		const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
		act(() => {
			const pasteEv = new Event("paste", { bubbles: true, cancelable: true });
			Object.defineProperty(pasteEv, "clipboardData", {
				configurable: true,
				value: { files: [file], items: [{ kind: "file", type: "image/png", getAsFile: () => file }] },
			});
			textarea.dispatchEvent(pasteEv);
		});
		await flushLazy(() => composerBox.querySelector("[data-composer-attachment]") !== null && !composerBox.textContent?.includes("上传中"));

		// Supplement the selected option and send from chat
		act(() => { setTextareaValue(textarea, "采用方案 A\n补充：同时限制并发为 4"); });
		expect(sendBtn.disabled).toBe(false);
		act(() => { sendBtn.click(); });
		await flushLazy(() => sentPayloads.length === 1);

		expect(sentPayloads[0]?.text).toContain("采用方案 A");
		expect(sentPayloads[0]?.text).toContain("补充：同时限制并发为 4");
		expect(sentPayloads[0]?.images).toEqual(["/api/images/shot-1"]);
		expect(shell.getAttribute("data-compact-pane")).toBe("chat");

		// Closed issues still accept follow-up messages in chat.
		act(() => {
			syncStore.applyAction({
				seq: 89,
				ts: Date.now(),
				op: "upsert",
				entityType: "issue",
				entityId: "I54701",
				payload: { ...issue, state: "done", status: "done" },
			});
			textarea.blur();
		});
		await flush();
		expect(dom.container.querySelector('[data-pane="chat"] textarea')).not.toBeNull();
	});

	it("keeps drafts in the right chat pane across desktop preview and collapse", async () => {
		setViewport(1440, 900);
		const issue = makeIssue({
			id: "I54702",
			title: "桌面全屏阅读交付物",
			state: "doing",
			assigneeId: "root",
			hasArtifacts: true,
			artifactCount: 1,
			artifactTabs: [{ id: "tab-md", kind: "md", label: "report.md", path: "deliverables/I54702/report.md" }],
		});
		const boot = makeBootstrap({ openIssues: [issue] });
		syncStore.hydrate(boot);

		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
			const url = reqUrl(input);
			if (url.includes("/api/bootstrap")) return jsonRes(boot);
			if (url.includes("/api/issues/owner-rail")) {
				return jsonRes({ pending: [], recent: [], counts: { pending: 0, pendingNeedsReply: 0, pendingUnread: 0, recent: 0, unread: 0, totalExposed: 0 } });
			}
			if (url.includes("/api/issues/I54702")) {
				return jsonRes({ issue: { ...issue, body: "![[deliverables/I54702/report.md]]" }, replies: [] });
			}
			return new Response("# 深度调研报告\n\n正文内容", { status: 200, headers: { "content-type": "text/markdown" } });
		}));

		window.history.replaceState(null, "", "/issue/I54702");
		dom.render(<App />);
		await flushLazy(() => dom.container.querySelector('[data-ref-action="open-pane"]') !== null && dom.container.querySelector('[data-pane="chat"] textarea') !== null);

		// The dock owns the only composer.
		act(() => { dom.container.querySelector<HTMLButtonElement>('[data-ref-action="open-pane"]')!.click(); });
		await flushLazy(() => dom.container.querySelector("[data-artifacts-pane]") !== null);
		expect(dom.container.querySelector("[data-artifacts-pane] textarea")).toBeNull();
		expect(dom.container.querySelectorAll("textarea")).toHaveLength(1);

		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-stage-fullscreen-toggle]")!.click(); });
		await flush();
		expect(dom.container.querySelector("[data-workbench-shell]")?.getAttribute("data-chat-mode")).toBe("collapsed");
		expect(dom.container.querySelector("[data-artifacts-pane] textarea")).toBeNull();
		expect(dom.container.querySelector("textarea")).toBeNull();

		// 3. Draft updates while collapsed stay out of ArtifactsPane and restore into the reopened right ChatPane dock
		act(() => { writeDraft(draftKeyForIssue(issue.id), "第三节参数改用 128"); });
		expect(dom.container.querySelector("textarea")).toBeNull();
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-chat-reopen]")!.click(); });
		await flushLazy(() => !!dom.container.querySelector('[data-pane="chat"] textarea'));
		expect(dom.container.querySelector("[data-artifacts-pane] textarea")).toBeNull();
		expect(dom.container.querySelectorAll("textarea")).toHaveLength(1);
		expect(dom.container.querySelector<HTMLTextAreaElement>('[data-pane="chat"] textarea')?.value).toBe("第三节参数改用 128");

		// 4. Collapsing the reopened chat dock removes the textarea again while preserving the draft
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-chat-collapse]")!.click(); });
		expect(dom.container.querySelector("textarea")).toBeNull();
	});
});

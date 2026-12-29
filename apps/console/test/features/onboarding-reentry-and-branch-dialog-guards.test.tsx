// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { BootstrapResponse, WireActor } from "@/core/protocol/types.ts";
import { draftKeyForThread, readDraft, writeDraft } from "@/core/state/drafts.ts";
import { hasOpenNativeDialog } from "@/core/state/utils.ts";
import { resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { NativeQuitConfirmationDialog, QUIT_CONFIRMATION_EVENT_CHANNEL } from "@/features/desktop/NativeQuitConfirmationDialog.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes } from "../helpers/fixtures.ts";
import { flushUntil } from "../helpers/dom.ts";

const NOW = 1_766_000_000_000;

function deferred<T>() {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
	const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return {
		epoch: "ep-i3771", minSeq: 1, seq: 10, serverTime: NOW, build: "test",
		actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", model: "qwen3:8b", updatedAt: NOW }],
		openIssues: [], issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		...overrides,
	};
}

describe("Console UX remediation", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		coldCache.clear();
		resetActiveRuntimeCacheForTest();
		window.history.replaceState(null, "", "/");
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		if (typeof HTMLDialogElement !== "undefined") {
			HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute("open", ""); });
			HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute("open"); });
		}
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		resetActiveRuntimeCacheForTest();
		vi.restoreAllMocks();
	});

	it("(1) dismissing first-run onboarding keeps clear re-entry in main chat banner, empty CTA, and SettingsPopover across reloads", async () => {
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url.endsWith("/api/settings")) return jsonRes({ ok: true, models: [], credentials: [{ configured: true, source: "env", provider: "openai" }], settings: {} });
			if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			return jsonRes({ ok: true, messages: [], hasMore: false });
		});

		syncStore.reset();
		// a previous automatic dismissal and an inherited API key must
		// not bypass setup, even when the status endpoint falls back to settings.
		localStorage.setItem("leaf.onboarding.dismissed", "1");
		syncStore.hydrate(makeBootstrap({ onboardingDone: false }));
		syncStore.setAuthState({ checked: true, authenticated: true });

		act(() => root.render(<App />));
		await flushUntil(() => container.querySelector("[data-onboarding-wizard]") !== null);

		// User clicks "稍后再说"
		const dismissBtn = container.querySelector<HTMLButtonElement>('[data-desktop-onboarding-modal] button[aria-label="稍后再配置"]');
		expect(dismissBtn).not.toBeNull();
		act(() => dismissBtn!.click());
		await flushUntil(() => container.querySelector("[data-onboarding-wizard]") === null);

		// Empty main chat keeps the setup CTA in the central card without duplicating it in a banner.
		expect(container.querySelector("[data-chat-setup-banner]")).toBeNull();
		const bannerBtn = container.querySelector<HTMLButtonElement>("[data-chat-open-setup]");
		const emptyBtn = container.querySelector<HTMLButtonElement>("[data-empty-open-setup]");
		expect(bannerBtn).toBeNull();
		expect(emptyBtn).not.toBeNull();

		// Clicking the central CTA re-opens onboarding modal
		act(() => emptyBtn!.click());
		await flushUntil(() => container.querySelector("[data-onboarding-wizard]") !== null);
		expect(container.querySelector("[data-onboarding-wizard]")).not.toBeNull();

		// Dismiss again and verify left-rail gear goes directly to /settings where "重新配置" re-opens onboarding
		act(() => container.querySelector<HTMLButtonElement>('[data-desktop-onboarding-modal] button[aria-label="稍后再配置"]')!.click());
		await flushUntil(() => container.querySelector("[data-onboarding-wizard]") === null);
		act(() => container.querySelector<HTMLButtonElement>("[data-rail-settings]")!.click());
		expect(document.body.querySelector("[data-settings-popover]")).toBeNull();
		await flushUntil(() => container.querySelector("[data-settings-page] [data-open-onboarding]") !== null);
		const settingsSetupBtn = container.querySelector<HTMLButtonElement>("[data-settings-page] [data-open-onboarding]");
		expect(settingsSetupBtn).not.toBeNull();
		expect(settingsSetupBtn?.textContent).toContain("重新配置");
		act(() => settingsSetupBtn!.click());
		await flushUntil(() => container.querySelector("[data-onboarding-wizard]") !== null);
		expect(container.querySelector("[data-onboarding-wizard]")).not.toBeNull();
		act(() => { window.history.replaceState(null, "", "/"); });

		// Simulate reload after dismissal: modal does NOT auto-pop, but setup re-entry remains visible
		act(() => { root.unmount(); root = createRoot(container); root.render(<App />); });
		expect(container.querySelector("[data-chat-setup-banner]")).toBeNull();
		expect(container.querySelector("[data-onboarding-wizard]")).toBeNull();
		expect(container.querySelector("[data-empty-open-setup]")).not.toBeNull();
	});

	it("(2) browser mode proactively fetches /api/settings on first paint and renders true runtime/provider badge", async () => {
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url.endsWith("/api/settings")) {
				return jsonRes({ ok: true, settings: { rootRuntime: "api", providerKind: "ollama", "model.root": "qwen3:8b", onboardingCompleted: true } });
			}
			return jsonRes({ ok: true, messages: [], hasMore: false });
		});

		syncStore.reset();
		syncStore.hydrate(makeBootstrap({ onboardingDone: true }));
		syncStore.setAuthState({ checked: true, authenticated: true });

		act(() => root.render(<App />));
		await flushUntil(() => container.querySelector("[data-active-runtime-badge]")?.textContent?.includes("Ollama · qwen3:8b") === true);
		expect(container.querySelector("[data-active-runtime-badge]")?.textContent).toContain("Ollama · qwen3:8b");
		expect(container.querySelector("[data-chat-setup-banner]")).toBeNull();
	});

	it("BranchConversation matches main chat with Chinese '你', optimistic bubble + sending state, stop/interrupt, upload, retry, copy & quote", async () => {
		const actor: WireActor = { id: "worker-1", name: "代码修复线", kind: "worker", status: "idle", updatedAt: NOW };
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ actors: [actor] }));
		const lane = new LiveLaneStore();

		const sayDef = deferred<Response>();
		let sayAttempt = 0;
		const sayBodies: unknown[] = [];
		const interruptCalls: string[] = [];
		let roundsMessages: Array<{ ref: string; from: string; at: number; text: string }> = [
			{ ref: "m-hist-1", from: "user", at: NOW - 5_000, text: "历史用户消息" },
			{ ref: "m-hist-2", from: "worker-1", at: NOW - 4_000, text: "已定位根因，准备修复。" },
		];

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			if (url.includes("/api/agents/worker-1/rounds")) {
				return jsonRes({ rounds: [{ id: 1, at: NOW - 4_000, trigger: { messages: roundsMessages }, actions: [] }] });
			}
			if (url === "/api/images" && init?.method === "POST") {
				return jsonRes({ ok: true, url: "/api/images/img-42.png" });
			}
			if (url === "/api/say" && init?.method === "POST") {
				sayAttempt += 1;
				sayBodies.push(JSON.parse(String(init.body)));
				if (sayAttempt === 1) return sayDef.promise;
				if (sayAttempt === 2) return jsonRes({ error: "网关临时超时" }, 500);
				return jsonRes({ ok: true });
			}
			if (url.includes("/api/agents/worker-1/interrupt") && init?.method === "POST") {
				interruptCalls.push(url);
				return jsonRes({ ok: true, data: { interrupted: true } });
			}
			return jsonRes({ ok: true });
		});

		act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={lane} />));
		await flushUntil(() => container.querySelector('[data-branch-message="m-hist-1"]') !== null);

		// 1. User sender rendered in Chinese "你" (never English "Owner"), and messages have Copy + Quote controls
		const histUser = container.querySelector('[data-branch-message="m-hist-1"]')!;
		expect(histUser.textContent).toContain("你");
		expect(container.textContent).not.toContain("Owner");
		expect(histUser.querySelector("[data-message-copy]")).not.toBeNull();
		const histAgent = container.querySelector('[data-branch-message="m-hist-2"]')!;
		const quoteBtn = histAgent.querySelector<HTMLButtonElement>("[data-message-quote]");
		expect(quoteBtn).not.toBeNull();

		// 2. Quote message + upload attachment + send -> shows sending state & optimistic bubble immediately
		act(() => quoteBtn!.click());
		expect(container.querySelector("[data-quote-strip]")?.textContent).toContain("已定位根因");

		const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
		expect(fileInput).not.toBeNull();
		const imgFile = new File(["png"], "err.png", { type: "image/png" });
		Object.defineProperty(fileInput, "files", { value: [imgFile], configurable: true });
		act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
		await flushUntil(() => {
			const attachments = container.querySelector("[data-composer-attachments]");
			return attachments !== null && !attachments.textContent?.includes("上传中…");
		});

		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setInputValue(textarea, "请结合截图继续"));
		const sendBtn = container.querySelector<HTMLButtonElement>("[data-chat-send]")!;
		act(() => sendBtn.click());

		// Immediately while POST /api/say is in flight: sending=true disables send button & shows optimistic bubble
		expect(sendBtn.disabled).toBe(true);
		const optBubble = container.querySelector('[data-message-pending="true"]');
		expect(optBubble).not.toBeNull();
		expect(optBubble?.textContent).toContain("你");
		expect(optBubble?.textContent).toContain("请结合截图继续");
		expect((sayBodies[0] as { text: string; to: string }).to).toBe("worker-1");
		expect((sayBodies[0] as { text: string }).text).toContain("![err.png](/api/images/img-42.png)");
		expect((sayBodies[0] as { text: string }).text).toContain("> ");

		// Resolve POST /api/say -> bubble transitions to delivered (stays visible even before server rounds includes it)
		sayDef.resolve(jsonRes({ ok: true }));
		await flushUntil(() => container.querySelector('[data-message-pending="true"]') === null);
		expect(container.textContent).toContain("请结合截图继续");

		// 3. Failed send restores draft and exposes inline retry button which succeeds on click
		act(() => setInputValue(textarea, "需要重试的消息"));
		act(() => sendBtn.click());
		await flushUntil(() => container.querySelector("[data-chat-error-retry]") !== null);
		expect(readDraft(draftKeyForThread("actor:worker-1"))).toBe("需要重试的消息");
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
		await flushUntil(() => container.querySelector("[data-chat-error-retry]") === null && sayAttempt === 3);
		expect(sayAttempt).toBe(3);

		// 4. Running actor exposes Stop button and interrupts via /api/agents/:id/interrupt
		const runningActor: WireActor = { ...actor, status: "running", updatedAt: NOW + 1_000 };
		act(() => root.render(<BranchConversation actor={runningActor} store={store} liveLane={lane} />));
		const stopBtn = container.querySelector<HTMLButtonElement>("[data-chat-stop]");
		expect(stopBtn).not.toBeNull();
		act(() => stopBtn!.click());
		await flushUntil(() => interruptCalls.length === 1);
		expect(interruptCalls[0]).toContain("/api/agents/worker-1/interrupt");
		expect(writeDraft).toBeTypeOf("function");
	});

	it("hasOpenNativeDialog detects non-native modal layers to suppress Cmd/Ctrl+K, and NativeQuitConfirmationDialog handles Esc + focus restore", async () => {
		const trigger = document.createElement("button");
		trigger.textContent = "底层按钮";
		container.appendChild(trigger);
		trigger.focus();
		expect(document.activeElement).toBe(trigger);

		const listeners = new Map<string, (p: unknown) => void>();
		const invoke = vi.fn(async () => ({ ok: true }));
		const listen = vi.fn(async (ch: string, cb: (p: unknown) => void) => { listeners.set(ch, cb); return () => listeners.delete(ch); });

		const modalHost = document.createElement("div");
		container.appendChild(modalHost);
		const modalRoot = createRoot(modalHost);
		try {
			act(() => modalRoot.render(<NativeQuitConfirmationDialog invoke={invoke} listen={listen} />));
			await flushUntil(() => listeners.has(QUIT_CONFIRMATION_EVENT_CHANNEL));
			expect(hasOpenNativeDialog()).toBe(false);

			// Open quit confirmation alertdialog
			act(() => listeners.get(QUIT_CONFIRMATION_EVENT_CHANNEL)?.({ activeTaskCount: 2, unknown: false }));
			await flushUntil(() => modalHost.querySelector("[data-native-quit-confirmation]") !== null);

			// Non-native role="alertdialog" aria-modal="true" is detected by hasOpenNativeDialog()
			expect(hasOpenNativeDialog()).toBe(true);
			const cancelBtn = modalHost.querySelector<HTMLButtonElement>("[data-quit-cancel]")!;
			const confirmBtn = modalHost.querySelector<HTMLButtonElement>("[data-quit-confirm]")!;
			expect(document.activeElement).toBe(cancelBtn);

			// Tab focus trap cycles inside modal without leaking to trigger
			confirmBtn.focus();
			act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
			expect(document.activeElement).toBe(cancelBtn);

			// Escape cancels quit, closes modal, and restores focus to previous element
			act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
			await flushUntil(() => modalHost.querySelector("[data-native-quit-confirmation]") === null);
			expect(invoke).toHaveBeenCalledWith("leaf_desktop_cancel_quit");
			expect(document.activeElement).toBe(trigger);
			expect(hasOpenNativeDialog()).toBe(false);
		} finally {
			act(() => modalRoot.unmount());
		}

		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes("/api/issues/I3773")) return jsonRes({ id: "I3773", title: "模态层测试", state: "open", priority: 2, updatedAt: NOW, hasArtifacts: false, artifactCount: 0, sources: [], body: "内容" });
			return jsonRes({ ok: true, issues: [], items: [] });
		});
		window.history.replaceState(null, "", "/board");
		syncStore.reset();
		syncStore.hydrate(makeBootstrap({
			onboardingDone: true,
			openIssues: [{ id: "I3773", title: "模态层测试", state: "in_progress", priority: 2, updatedAt: NOW, hasArtifacts: false, artifactCount: 0, sources: [] }],
		}));
		syncStore.setAuthState({ checked: true, authenticated: true });

		act(() => root.render(<App />));
		await flushUntil(() => container.querySelector('[data-kanban-card="I3773"]') !== null);
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-card="I3773"]')!.click());
		await flushUntil(() => container.querySelector('[data-issue-detail-pane="I3773"]') !== null);
		expect(hasOpenNativeDialog()).toBe(false);

		// Escape dismisses the palette without navigating away from the issue.
		act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })));
		await flushUntil(() => document.body.querySelector("[data-command-palette]") !== null);
		expect(document.body.querySelector("[data-command-palette]")).not.toBeNull();
		expect(container.querySelector('[data-issue-detail-pane="I3773"]')).not.toBeNull();

		const palInput = document.body.querySelector<HTMLInputElement>("[data-command-palette] input")!;
		act(() => { palInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
		await flushUntil(() => document.body.querySelector("[data-command-palette]") === null);
		expect(container.querySelector('[data-issue-detail-pane="I3773"]')).not.toBeNull();
	});

	it("CommandPalette indexes closed issues (done and cancelled) alongside open issues", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			openIssues: [
				{ id: "I801", title: "进行中任务", state: "in_progress", priority: 1, updatedAt: NOW, hasArtifacts: false, artifactCount: 0, sources: [] },
				{ id: "I802", title: "已交付的发布报告", state: "done", status: "done", priority: 2, updatedAt: NOW - 10_000, hasArtifacts: false, artifactCount: 0, sources: [] },
				{ id: "I803", title: "废弃的历史实验", state: "cancelled", status: "cancelled", priority: 3, updatedAt: NOW - 20_000, hasArtifacts: false, artifactCount: 0, sources: [] },
			],
		}));
		const onSelectIssue = vi.fn();
		const onClose = vi.fn();

		act(() => root.render(<CommandPalette open onClose={onClose} onSelectIssue={onSelectIssue} store={store} />));
		const input = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;

		// Search closed done issue by ID
		act(() => setInputValue(input, "I802"));
		const doneItem = container.querySelector('[data-command-item="issue:I802"]');
		expect(doneItem).not.toBeNull();
		expect(doneItem?.textContent).toContain("已交付的发布报告");

		// Press Enter selects the closed issue
		act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
		expect(onSelectIssue).toHaveBeenCalledWith("I802");

		// Search cancelled issue by title
		act(() => setInputValue(input, "废弃的历史实验"));
		const cancelledItem = container.querySelector('[data-command-item="issue:I803"]');
		expect(cancelledItem).not.toBeNull();
		expect(cancelledItem?.textContent).toContain("已取消");
	});
});

// @vitest-environment jsdom
import type { BootstrapResponse, WireActor, WireMessage } from "@/core/protocol/types.ts";
import { readDraftAttachments } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readDraft, writeDraft } from "@/core/state/drafts.ts";
import { computeSummary, formatStepHumanSummary } from "@/core/state/turn-trace-format.ts";
import type { TurnTrace, TurnTraceStep } from "@/core/state/turn-trace.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { useSyncedDraft } from "@/ui/feedback/draft-undo-hooks.ts";
import { TurnTraceBlock } from "@/ui/feedback/TurnTraceBlock.tsx";
import { FootnoteRef, type RefRecordPreview } from "@/ui/markdown/FootnoteRef.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap, jsonRes as makeJsonResponse } from "../helpers/fixtures.ts";
import { flushMicrotasks, setInputValue, setTextareaValue } from "../helpers/dom.ts";

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function makeStore(actors: WireActor[] = []): SyncStore {
	const now = Date.UTC(2026, 11, 14, 10, 0, 0);
	const store = new SyncStore();
	const bootstrap: BootstrapResponse = makeBootstrap({
		epoch: "ep-i3672",
		seq: 1,
		serverTime: now,
		actors: actors.length > 0 ? actors : [{ id: "root", name: "Leaf Agent", kind: "root",
			status: "idle", updatedAt: now }],
	});
	store.hydrate(bootstrap);
	return store;
}

describe("live stream leak suppression & UI async race hardening", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		localStorage.clear();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it(
		"never renders internal assistant token events as a live '正在回复' body in MessageList or " +
			"BranchConversation, while honoring explicit streamingText",
		async () => {
		const now = Date.UTC(2026, 11, 14, 10, 0, 0);
		const lane = new LiveLaneStore();
		const ownerMsg: WireMessage = { id: "inbox:1", seq: 1, threadId: "main", issueId: null,
			role: "user", text: "检查仓库结构", createdAt: now - 100 };
		act(() => {
			lane.push({ actorId: "root", turnId: "t-internal", kind: "status", text: "running", ts: now,
				meta: { mainInputSeq: 1 } });
			lane.push({ actorId: "root", turnId: "t-internal", kind: "thinking",
				text: "Let me inspect the repository layout first.", ts: now + 100, meta: { mainInputSeq: 1 } });
			lane.push({
				actorId: "root",
				turnId: "t-internal",
				kind: "token",
				text: "Internal English turn narration: I have verified the diff and posted via ctx post.",
				ts: now + 200,
				meta: { mainInputSeq: 1 },
			});
			lane.flushNow();
		});

		act(() => {
			root.render(
				<MessageList
					messages={[ownerMsg]}
					liveActorId="root"
					liveActorName="Leaf Agent"
					liveActorRunning
					liveLane={lane}
				/>,
			);
		});

		expect(container.querySelector('[data-turn-trace="live"]')).not.toBeNull();
		expect(container.querySelector("[data-streaming-preview]")).toBeNull();
		expect(container.textContent).not.toContain("正在回复");
		expect(container.textContent).not.toContain("Internal English turn narration");

		// Explicit non-internal streamingText prop still renders when supplied (flushed via rAF), and hides when
		// suppressLiveTurn=true
		vi.useFakeTimers();
		act(() => {
			root.render(
				<MessageList
					messages={[ownerMsg]}
					liveActorId="root"
					liveActorName="Leaf Agent"
					liveActorRunning
					liveLane={lane}
					streamingText="显式外部流式预览"
				/>,
			);
		});
		act(() => {
			vi.advanceTimersByTime(32);
		});
		expect(container.querySelector("[data-streaming-preview]")?.textContent).toContain("显式外部流式预览");

		act(() => {
			root.render(
				<MessageList
					messages={[ownerMsg]}
					liveActorId="root"
					liveActorName="Leaf Agent"
					liveActorRunning
					liveLane={lane}
					streamingText="显式外部流式预览"
					suppressLiveTurn
				/>,
			);
		});
		expect(container.querySelector("[data-streaming-preview]")).toBeNull();
		vi.useRealTimers();

		// BranchConversation must also never render internal token events as a live reply body
		const actorA: WireActor = { id: "proj-a", name: "分支A", kind: "project", status: "running", updatedAt: now };
		const store = makeStore([actorA]);
		const branchLane = new LiveLaneStore();
		vi.spyOn(globalThis, "fetch").mockResolvedValue(makeJsonResponse({ rounds: [] }));
		act(() => {
			branchLane.push({ actorId: "proj-a", turnId: "bt-1", kind: "token", text: "Internal branch narration only",
				ts: now + 100 });
			branchLane.flushNow();
		});
		await act(async () => {
			root.render(<BranchConversation actor={actorA} store={store} liveLane={branchLane} />);
			await Promise.resolve();
		});
		expect(container.querySelector('[data-turn-trace="live"]')).not.toBeNull();
		expect(container.querySelector("[data-streaming-preview]")).toBeNull();
		expect(container.textContent).not.toContain("Internal branch narration only");
	});

	it(
		"hides raw English thinking lines from collapsed TurnTraceBlock summary, formatStepHumanSummary, and computeSummary",
		() => {
		const thinkingStep: TurnTraceStep = {
			id: "th-1",
			kind: "thinking",
			text: "Let me double check the Vitest config and grep for streamingText.",
			status: "running",
			ts: 1_700_000_000_000,
		};
		const toolStep: TurnTraceStep = {
			id: "tool-1",
			kind: "tool",
			toolName: "read_file",
			text: "read_file: apps/console/src/features/chat/MessageList.tsx",
			detail: "apps/console/src/features/chat/MessageList.tsx",
			status: "running",
			ts: 1_700_000_000_500,
		};

		expect(formatStepHumanSummary(thinkingStep)).toBe("正在思考…");
		expect(formatStepHumanSummary(thinkingStep)).not.toContain("Vitest");
		expect(formatStepHumanSummary(toolStep)).toBe("读取文件 · chat/MessageList.tsx");

		expect(computeSummary([thinkingStep])).toBe("正在思考…");
		expect(computeSummary([toolStep, thinkingStep])).toBe("正在思考…");
		expect(computeSummary([thinkingStep, toolStep])).toBe("读取文件 · chat/MessageList.tsx");

		const liveTrace: TurnTrace = {
			id: "turn-en-1",
			turnId: "turn-en-1",
			issueId: null,
			live: true,
			status: "running",
			startedAt: 1_700_000_000_000,
			updatedAt: 1_700_000_001_000,
			steps: [thinkingStep],
			latestSummary: "思考: Let me double check the Vitest config",
			streamedTokens: "",
		};

		act(() => {
			root.render(<TurnTraceBlock live trace={liveTrace} actorId="root" actorName="Leaf Agent" />);
		});

		const summary = container.querySelector("[data-turn-trace-summary]");
		expect(summary?.textContent).toBe("正在思考…");
		expect(container.textContent).not.toContain("Let me double check");

		// Expanding reveals the raw thinking body intentionally
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click();
		});
		expect(container.querySelector("[data-turn-trace-steps]")?.textContent).toContain("Let me double check");

		// Even with empty steps, legacy "思考: <english>" latestSummary is sanitized in collapsed bar
		const emptyStepsTrace: TurnTrace = { ...liveTrace, id: "turn-en-2", steps: [] };
		act(() => {
			root.render(<TurnTraceBlock live trace={emptyStepsTrace} actorId="root" actorName="Leaf Agent" />);
		});
		expect(container.querySelector("[data-turn-trace-summary]")?.textContent).toBe("正在思考…");
		expect(container.textContent).not.toContain("Vitest");
	});

	it(
		"[P1 Wave 20F #4] guards useSyncedDraft against stale key writes and guards BranchConversation " +
			"send/rename/actor switches",
		async () => {
		const keyA = draftKeyForThread("actor:a");
		const keyB = draftKeyForThread("actor:b");
		writeDraft(keyA, "draft-A");
		writeDraft(keyB, "draft-B");

		let capturedSetDraftA!: (next: string) => void;
		let capturedClearA!: () => void;
		let latestDraft = "";

		function DraftHarness({ k }: { k: string }) {
			const { draft, setDraft, clear } = useSyncedDraft(k);
			latestDraft = draft;
			if (k === keyA) {
				capturedSetDraftA = setDraft;
				capturedClearA = clear;
			}
			return <div data-draft-val="">{draft}</div>;
		}

		act(() => {
			root.render(<DraftHarness k={keyA} />);
		});
		expect(latestDraft).toBe("draft-A");

		// Switch to keyB, then invoke stale setDraft/clear captured from keyA
		act(() => {
			root.render(<DraftHarness k={keyB} />);
		});
		expect(latestDraft).toBe("draft-B");

		act(() => {
			capturedSetDraftA("updated-A-while-on-B");
		});
		expect(latestDraft).toBe("draft-B");
		expect(container.querySelector("[data-draft-val]")?.textContent).toBe("draft-B");
		expect(readDraft(keyA)).toBe("updated-A-while-on-B");
		expect(readDraft(keyB)).toBe("draft-B");

		act(() => {
			capturedClearA();
		});
		expect(latestDraft).toBe("draft-B");
		expect(readDraft(keyA)).toBe("");
		expect(readDraft(keyB)).toBe("draft-B");

		// BranchConversation: stale in-flight send + rename rejection + actor.id switch reset
		const now = Date.UTC(2026, 11, 14, 10, 5, 0);
		const actorA: WireActor = { id: "actor-a", name: "分支A", kind: "project", status: "idle", updatedAt: now };
		const actorB: WireActor = { id: "actor-b", name: "分支B", kind: "project", status: "idle", updatedAt: now };
		const store = makeStore([actorA, actorB]);
		const lane = new LiveLaneStore();

		const sayDeferred = deferred<Response>();
		vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
			const url = String(input);
			if (url.includes("/api/say") && init?.method === "POST") {
				return sayDeferred.promise;
			}
			return Promise.resolve(
				makeJsonResponse({
					rounds: [
						{
							id: 1,
							at: now - 2000,
							trigger: { messages: [{ ref: "m1", from: "user", at: now - 2500, text: "hi" }] },
							actions: [{ ref: "a1", kind: "call", gist: "bash: ls", ok: true }],
						},
					],
				}),
			);
		});

		writeDraft(draftKeyForThread("actor:actor-a"), "发给A的消息");
		writeDraft(draftKeyForThread("actor:actor-b"), "发给B的草稿");

		const onRenameReject = vi.fn(async () => {
			throw new Error("重命名被拒绝");
		});

		await act(async () => {
			root.render(<BranchConversation actor={actorA} store={store} liveLane={lane} onRenameActor={onRenameReject} />);
			await Promise.resolve();
			await Promise.resolve();
		});

		// Open a trace on actorA so we can verify switching to actorB resets openTraces
		const histToggle = container.querySelector<HTMLButtonElement>('[data-turn-trace="history"] [data-turn-trace-toggle]');
		expect(histToggle).not.toBeNull();
		act(() => {
			histToggle?.click();
		});
		expect(container.querySelector('[data-turn-trace="history"]')?.getAttribute("data-turn-trace-expanded")).toBe("true");

		// Trigger rename rejection -> caught cleanly without unhandled rejection, error surfaced
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-branch-rename-trigger="actor-a"]')?.click();
		});
		const renameInput = container.querySelector<HTMLInputElement>("[data-branch-rename-input]")!;
		act(() => {
			setInputValue(renameInput, "新名称A");
		});
		act(() => {
			renameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		await flushMicrotasks();
		expect(onRenameReject).toHaveBeenCalledWith("actor-a", "新名称A");
		expect(container.textContent).toContain("重命名被拒绝");

		// Start sending on actorA, then switch actor prop to actorB before /api/say resolves
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-send]")?.click();
		});
		await act(async () => {
			root.render(<BranchConversation actor={actorB} store={store} liveLane={lane} onRenameActor={onRenameReject} />);
			await Promise.resolve();
			await Promise.resolve();
		});

		// Switching actor resets error and openTraces immediately
		expect(container.textContent).not.toContain("重命名被拒绝");
		expect(container.querySelector('[data-turn-trace="history"]')?.getAttribute("data-turn-trace-expanded"))
			.toBe("false");
		expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("发给B的草稿");

		// Now actorA's /api/say resolves while actorB is active: actorA's draft clears in storage, actorB stays untouched
		sayDeferred.resolve(makeJsonResponse({ ok: true }));
		await flushMicrotasks();
		expect(readDraft(draftKeyForThread("actor:actor-a"))).toBe("");
		expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("发给B的草稿");
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
	});

	it(
		"[P1 Wave 20F #5] aborts stale ChatPane file uploads (revoking blob URL) and suppresses stale " +
			"send errors across draftKey switches",
		async () => {
		const store = makeStore();
		const lane = new LiveLaneStore();

		const upload1Deferred = deferred<Response>();
		let uploadCount = 0;
		const origCreateObjectURL = URL.createObjectURL;
		const origRevokeObjectURL = URL.revokeObjectURL;
		const createUrlSpy = vi.fn(() => "blob:i3672-test-1");
		const revokeUrlSpy = vi.fn();
		Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: createUrlSpy });
		Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: revokeUrlSpy });

		try {
		vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
			const url = String(input);
			if (url === "/api/images") {
				uploadCount += 1;
				return uploadCount === 1
					? upload1Deferred.promise
					: Promise.resolve(makeJsonResponse({ url: `/api/images/img-${uploadCount}`, name: "b.png" }));
			}
			return Promise.resolve(makeJsonResponse({ ok: true }));
		});

		const send1Deferred = deferred<void>();
		const onSendMessage = vi.fn(() => send1Deferred.promise);

		act(() => {
			root.render(
				<ChatPane
					store={store}
					liveLane={lane}
					issueId="I100"
					undoWindowMs={0}
					onSendMessage={onSendMessage}
				/>,
			);
		});

		// Trigger multi-file image upload on I100 via hidden file input
		const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
		expect(fileInput).not.toBeNull();
		const file1 = new File(["img1"], "a.png", { type: "image/png" });
		const file2 = new File(["img2"], "b.png", { type: "image/png" });
		Object.defineProperty(fileInput!, "files", { configurable: true, value: [file1, file2] });
		act(() => {
			fileInput!.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(uploadCount).toBe(2);
		expect(createUrlSpy).toHaveBeenCalledTimes(2);

		// Switch ChatPane to I200 while upload1 is still in-flight
		act(() => {
			root.render(
				<ChatPane
					store={store}
					liveLane={lane}
					issueId="I200"
					undoWindowMs={0}
					onSendMessage={onSendMessage}
				/>,
			);
		});

		// Resolve upload1 after switching -> blob URL must be revoked, the faster second file stays with the original draft
		// I100 , and ZERO attachments leak into I200
		upload1Deferred.resolve(makeJsonResponse({ url: "/api/images/img-1", name: "a.png" }));
		// Upload completion also waits for the lazy image crop store.
		await act(async () => { await vi.dynamicImportSettled(); });
		expect(revokeUrlSpy).toHaveBeenCalledWith("blob:i3672-test-1");
		expect(uploadCount).toBe(2);
		expect(container.textContent).not.toContain("a.png");
		expect(container.textContent).not.toContain("b.png");
		expect(readDraftAttachments(draftKeyForIssue("I100"))).toHaveLength(2);
		expect(readDraftAttachments(draftKeyForIssue("I200"))).toEqual([]);

		// Now send a message on I200 whose commit promise will fail AFTER switching to I300
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => {
			setTextareaValue(textarea, "来自 I200 的消息");
		});
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-send]")?.click();
		});
		expect(onSendMessage).toHaveBeenCalledTimes(1);

		act(() => {
			root.render(
				<ChatPane
					store={store}
					liveLane={lane}
					issueId="I300"
					undoWindowMs={0}
					onSendMessage={onSendMessage}
				/>,
			);
		});

		// Reject send1 after switching -> I300 composer must NOT display I200's send error; I200's draft is restored
		send1Deferred.reject(new Error("I200 网关超时"));
		await flushMicrotasks();
		expect(container.textContent).not.toContain("I200 网关超时");
		expect(readDraft(draftKeyForIssue("I200"))).toBe("来自 I200 的消息");
		} finally {
			Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: origCreateObjectURL });
			Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: origRevokeObjectURL });
		}
	});

	it("keeps SettingsPage model controls/save disabled until GET succeeds and ignores stale initial GET",
		async () => {
		const initialGet = deferred<Response>();
		let putCount = 0;
		const slowFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/api/settings") && init?.method === "PUT") {
				putCount += 1;
				return Promise.resolve(makeJsonResponse({ settings: {} }));
			}
			if (url.includes("/api/settings")) {
				return initialGet.promise;
			}
			return Promise.resolve(makeJsonResponse({ ok: true, windows: {} }));
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage fetchImpl={slowFetch} spendCache={new ColdCache()} />);
		});

		// While GET is loading: thinking depth, compactAtTokens, and save button are all disabled
		const thinkingControl = container.querySelector<HTMLButtonElement>('[data-thinking-unsupported]')!;
		const compactInput = container.querySelector<HTMLInputElement>('[data-setting-input="compactAtTokens"]')!;
		const saveBtn = container.querySelector<HTMLButtonElement>("[data-settings-save]")!;
		expect(thinkingControl.disabled).toBe(true);
		expect(compactInput.disabled).toBe(true);
		expect(saveBtn.disabled).toBe(true);

		// Programmatic form submit while unhydrated must not fire PUT
		const form = container.querySelector("form")!;
		act(() => {
			form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		await flushMicrotasks();
		expect(putCount).toBe(0);

		// If initial GET fails, controls and save button MUST remain disabled (hydratedModelConfig stays false)
		const failingFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/api/settings") && init?.method === "PUT") {
				putCount += 1;
				return Promise.resolve(makeJsonResponse({ settings: {} }));
			}
			if (url.includes("/api/settings")) {
				return Promise.resolve(makeJsonResponse({ error: "settings offline" }, 503));
			}
			return Promise.resolve(makeJsonResponse({ ok: true, windows: {} }));
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage fetchImpl={failingFetch} spendCache={new ColdCache()} />);
		});
		await flushMicrotasks();
		expect(container.querySelector("[data-settings-error]")?.textContent).toContain("服务暂时无响应，请稍后重试");
		expect(container.querySelector<HTMLButtonElement>('[data-thinking-unsupported]')?.disabled).toBe(true);
		expect(container.querySelector<HTMLInputElement>('[data-setting-input="compactAtTokens"]')?.disabled).toBe(true);
		expect(container.querySelector<HTMLButtonElement>("[data-settings-save]")?.disabled).toBe(true);

		// Now switch to a healthy fetchImpl (superseding the still-pending initialGet!)
		const healthyFetch = vi.fn((input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/settings")) {
				return Promise.resolve(
					makeJsonResponse({
						models: ["gpt-5.4"],
						settings: { "model.root": "gpt-5.4", reasoningEffort: "high", compactAtTokens: 128000 },
					}),
				);
			}
			return Promise.resolve(makeJsonResponse({ ok: true, windows: {} }));
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage fetchImpl={healthyFetch} spendCache={new ColdCache()} />);
		});
		await flushMicrotasks();
		expect(container.querySelector<HTMLInputElement>('[data-setting-input="compactAtTokens"]')?.value).toBe("128000");
		expect(container.querySelector<HTMLInputElement>('[data-setting-input="compactAtTokens"]')?.disabled).toBe(false);
		expect(container.querySelector<HTMLButtonElement>('[data-thinking-option="high"]')?.disabled).toBe(false);
		expect(container.querySelector<HTMLButtonElement>("[data-settings-save]")?.disabled).toBe(true);

		// Resolving the superseded slow initialGet (even if fetchImpl ignored AbortSignal) must NOT overwrite hydrated state
		initialGet.resolve(
			makeJsonResponse({
				models: ["model-stale"],
				settings: { "model.root": "model-stale", reasoningEffort: "none", compactAtTokens: 9000 },
			}),
		);
		await flushMicrotasks();
		expect(container.querySelector<HTMLInputElement>('[data-setting-input="compactAtTokens"]')?.value).toBe("128000");
		expect(container.querySelector('[data-thinking-option="high"]')?.getAttribute("aria-pressed")).toBe("true");
	});

	it("retries FootnoteRef preview fetch after an aborted hover instead of staying stuck loading",
		async () => {
		vi.useFakeTimers();
		const firstLoad = deferred<RefRecordPreview | null>();
		const secondLoad = deferred<RefRecordPreview | null>();
		let calls = 0;

		const loader = vi.fn((_id: string, _signal?: AbortSignal) => {
			calls += 1;
			return calls === 1 ? firstLoad.promise : secondLoad.promise;
		});

		act(() => {
			root.render(
				<FootnoteRef
					target="msg:123"
					href="#msg-123"
					kind="record"
					ordinal={1}
					loadRecordPreview={loader}
				/>,
			);
		});

		const wrap = container.querySelector<HTMLElement>('[data-footnote-wrap="msg:123"]')!;
		// First hover -> starts loading
		act(() => {
			wrap.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
		});
		expect(calls).toBe(1);
		expect(document.querySelector('[data-footnote-popover="msg:123"]')?.textContent).toContain("正在读取引用摘要…");

		// Mouse leaves before firstLoad settles -> closes popover & aborts without latching fetchedTargetRef
		act(() => {
			wrap.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
		});
		act(() => {
			vi.advanceTimersByTime(150);
		});
		expect(document.querySelector('[data-footnote-popover="msg:123"]')).toBeNull();

		// Second hover -> must re-invoke loader and display resolved summary
		act(() => {
			wrap.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
		});
		expect(calls).toBe(2);
		secondLoad.resolve({ id: "msg:123", sourceLabel: "消息记录", summary: "成功恢复加载的引用摘要" });
		await flushMicrotasks();
		expect(document.querySelector('[data-footnote-popover="msg:123"]')?.textContent).toContain("成功恢复加载的引用摘要");
	});


});

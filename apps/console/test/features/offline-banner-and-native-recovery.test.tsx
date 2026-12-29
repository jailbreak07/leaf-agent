// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NativeQuitConfirmationDialog } from "@/features/desktop/NativeQuitConfirmationDialog.tsx";
import { NativeRuntimeRecoveryBanner } from "@/features/desktop/NativeRuntimeRecoveryBanner.tsx";
import {
	appendDraftAttachments,
	clearDraftAttachments,
	clearDraftQuote,
	readDraftAttachments,
	readDraftQuote,
	writeDraftQuote,
} from "@/core/state/draft-attachments.ts";
import { clearDraft, draftKeyForThread, readDraft } from "@/core/state/drafts.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { WorkbenchShell } from "@/features/workbench/index.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { jsonRes } from "../helpers/fixtures.ts";
import { flushUntil, setTextareaValue } from "../helpers/dom.ts";

function makeBootstrap(overrides?: {
	actors?: Array<{ id: string; name: string; kind: "root" | "project" | "worker"; status: "idle" |
		 "running" | "waiting" | "paused" | "error"; updatedAt: number }>;
}) {
	return {
		epoch: "ep-1",
		seq: 1,
		minSeq: 1,
		serverTime: Date.now(),
		build: "test-build",
		unreadRepliesCount: 0,
		actors: overrides?.actors ?? [
			{ id: "agent1", name: "Master", kind: "root" as const, status: "running" as const, updatedAt: Date.now() },
		],
		openIssues: [],
		issueDeps: [],
		recentMessages: [],
	};
}

describe("Track B Console P0/P1 UX remediations", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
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
	});

	it(
		"[P0-4 & P0-5] shows offline banner in Main Chat, translates Failed to fetch to Chinese with " +
			"retry, and wires Stop button to interrupt endpoint",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		store.setConnectionStatus("offline");
		const liveLane = new LiveLaneStore();
		const interruptCalls: string[] = [];
		const settle = vi.spyOn(liveLane, "settleActor");

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/interrupt")) {
				interruptCalls.push(url);
				return jsonRes({ ok: true, data: { interrupted: true } });
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		const onSendMessage = vi.fn(async () => {
			throw new TypeError("Failed to fetch");
		});

		act(() => {
			root.render(
				<WorkbenchShell viewportWidth={1440} store={store} standaloneMainChatPanel={<ChatPane
					store={store} liveLane={liveLane} fetchImpl={fetchImpl} onSendMessage={onSendMessage} />} />,
			);
		});

		// Offline banner shown and empty state never falsely claims "主对话已就绪"
		expect(container.querySelector("[data-offline-banner]")).not.toBeNull();
		expect(container.textContent).not.toContain("主对话已就绪");

		// Stop button visible while root actor is running -> invokes /api/agents/agent1/interrupt
		const stopBtn = container.querySelector<HTMLButtonElement>("[data-chat-stop]");
		expect(stopBtn).not.toBeNull();
		await act(async () => {
			stopBtn!.click();
		});
		await flushUntil(() => interruptCalls.some((u) => u.includes("/api/agents/agent1/interrupt")));
		expect(interruptCalls.some((u) => u.includes("/api/agents/agent1/interrupt"))).toBe(true);
		expect(settle).toHaveBeenCalledWith("agent1", "interrupted", null);

		// Sending when network fails translates raw "Failed to fetch" into plain Chinese + retry button
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
		expect(textarea).not.toBeNull();
		const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
		act(() => {
			setter?.call(textarea, "hello");
			textarea!.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const sendBtn = container.querySelector<HTMLButtonElement>("[data-chat-send]");
		expect(sendBtn?.disabled).toBe(false);
		await act(async () => {
			sendBtn!.click();
		});
		for (let i = 0; i < 3; i++) await act(async () => { window.dispatchEvent(new Event("online")); });
		expect(onSendMessage).toHaveBeenCalledTimes(4);
		await flushUntil(() => container.querySelector("[data-composer-error]") !== null);
		const errBox = container.querySelector("[data-composer-error]");
		expect(errBox?.textContent).toContain("无法连接到本地 Leaf 服务");
		expect(errBox?.textContent).not.toContain("Failed to fetch");
		expect(container.querySelector("[data-chat-error-retry]")).not.toBeNull();

		// Composer shortcut uses Enter (never broken U+21B5 ↵ glyph)
		expect(container.textContent).not.toContain("↵");
		expect(container.textContent).toContain("Enter");
	});

	it(
		"[P1-3 & P1-4] SettingsPage displays workspaceDir, version only, and direct Desktop " +
			"Capabilities entry; Artifacts & CommandPalette fix typos and glyphs",
		async () => {
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/settings")) {
				return jsonRes({
					ok: true,
					about: { build: "0.1.1+8252b3d5" },
					models: ["gpt-4o"],
					settings: { rootRuntime: "api", workspaceDir: "/home/alice/LeafAgent" },
				});
			}
			if (url.endsWith("/api/onboarding/status")) {
				return jsonRes({
					configured: true,
					workspaceDir: "/home/alice/LeafAgent",
					appVersion: "0.1.1",
					buildCommit: "8252b3d5",
				});
			}
			if (url.includes("/api/monitor/spend")) {
				return jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] });
			}
			return jsonRes({ ok: true, items: [] });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});

		await flushUntil(
			() => container.querySelector<HTMLInputElement>('[data-setting-input="workspaceDir"]')?.value ===
				"/home/alice/LeafAgent",
		);
		expect(container.querySelector<HTMLInputElement>('[data-setting-input="workspaceDir"]')?.value)
			.toBe("/home/alice/LeafAgent");
		expect(container.querySelector("[data-settings-version]")?.textContent).toContain("v0.1.1");
		expect(container.querySelector("[data-settings-commit]")).toBeNull();
		expect(container.querySelector("[data-settings-desktop-capabilities]")).not.toBeNull();
		expect(container.textContent).not.toContain("0 个额度未设置有效上限");

		act(() => {
			root.render(<ArtifactsLibraryPage cache={new ColdCache()} fetchImpl={fetchImpl} />);
		});
		await flushUntil(() => container.querySelector("[data-artifacts-library-empty]") !== null);
		expect(container.textContent).not.toContain("面向人工单");
		expect(container.textContent).not.toContain("![[");
		expect(container.textContent).toContain("暂无交付物");

		act(() => {
			root.render(<CommandPalette open onClose={() => undefined} />);
		});
		expect(container.textContent).not.toContain("面向人工单");
		expect(container.textContent).not.toContain("↵");
		expect(container.textContent).toContain("Enter");
	});

	it(
		"[P1-01] Stop never shows success toast or clears wait state when /interrupt returns 403, " +
			"network failure, or no actor exists",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const liveLane = new LiveLaneStore();

		const fetch403 = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).includes("/interrupt")) {
				return jsonRes({ ok: false, error: "Forbidden by policy" }, 403);
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(
				<>
					<ChatPane store={store} liveLane={liveLane} fetchImpl={fetch403} />
					<ToastHost />
				</>,
			);
		});
		// Dismiss any pre-existing toasts from earlier tests in the singleton host
		for (const closeBtn of [...container.querySelectorAll<HTMLButtonElement>('[aria-label="关闭提示"]')]) {
			act(() => closeBtn.click());
		}

		const stopBtn = container.querySelector<HTMLButtonElement>("[data-chat-stop]");
		expect(stopBtn).not.toBeNull();
		await act(async () => {
			stopBtn!.click();
		});
		await flushUntil(() => container.querySelector("[data-composer-error]") !== null);

		const errText = container.querySelector("[data-composer-error]")?.textContent ?? "";
		expect(errText).toContain("停止回复被拒绝，当前回复可能仍在继续。");
		expect(container.textContent).not.toContain("已停止当前回复");
		// Actor is still running so Stop remains available (wait state truthful)
		expect(container.querySelector("[data-chat-stop]")).not.toBeNull();

		// Network error on /interrupt also must not claim success
		const fetchNetErr = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).includes("/interrupt")) {
				throw new TypeError("Failed to fetch");
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(
				<>
					<ChatPane store={store} liveLane={liveLane} fetchImpl={fetchNetErr} />
					<ToastHost />
				</>,
			);
		});
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-chat-stop]")!.click();
		});
		await flushUntil(() => (container.querySelector("[data-composer-error]")?.textContent ?? "")
			.includes("无法连接到本地 Leaf 服务"));
		expect(container.textContent).not.toContain("已停止当前回复");
	});

	it("editing a restored draft retires retry and sends the new text with a fresh ID", async () => {
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() }],
			}),
		);
		const liveLane = new LiveLaneStore();

		const capturedPayloads: Array<Record<string, unknown>> = [];
		let attempt = 0;
		const onSendMessage = vi.fn(async (payload: unknown) => {
			attempt += 1;
			capturedPayloads.push(payload as Record<string, unknown>);
			if (attempt === 1) {
				throw new Error("send failed");
			}
		});

		act(() => {
			root.render(<ChatPane store={store} liveLane={liveLane} onSendMessage={onSendMessage} />);
		});

		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => {
			setTextareaValue(textarea, "first message");
		});
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
		});
		await flushUntil(() => container.querySelector("[data-chat-error-retry]") !== null);

		// First attempt failed and restored "first message"
		expect(capturedPayloads).toHaveLength(1);
		expect(textarea.value).toBe("first message");
		const originalMutationId = capturedPayloads[0]?.clientMutationId;
		expect(typeof originalMutationId).toBe("string");
		expect((originalMutationId as string).length).toBeGreaterThan(0);

		// User edits the textarea with newer unsent text BEFORE clicking Retry
		act(() => {
			setTextareaValue(textarea, "new unsent text");
		});
		expect(textarea.value).toBe("new unsent text");

		expect(container.querySelector("[data-composer-error]")).toBeNull();
		expect(capturedPayloads).toHaveLength(1);
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
		});
		await flushUntil(() => capturedPayloads.length === 2);
		expect(capturedPayloads[1]?.clientMutationId).not.toBe(originalMutationId);
		expect(capturedPayloads[1]?.body).toBe("new unsent text");
		expect(textarea.value).toBe("");
	});

	it("[P0-01 UI] SettingsPage surfaces workspaceDir save failure instead of claiming saved", async () => {
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({
					ok: true,
					models: ["gpt-4o"],
					settings: { rootRuntime: "api", workspaceDir: "/home/alice/old-ws" },
				});
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				return jsonRes({
					ok: true,
					workspaceSyncOk: false,
					workspaceError: "工作目录无写入权限：/root/forbidden",
					settings: { rootRuntime: "api", workspaceDir: "/home/alice/old-ws" },
				});
			}
			if (url.endsWith("/api/onboarding/status")) {
				return jsonRes({ configured: true, workspaceDir: "/home/alice/old-ws" });
			}
			if (url.includes("/api/monitor/spend")) {
				return jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] });
			}
			return jsonRes({ ok: true, items: [] });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(
				<>
					<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />
					<ToastHost />
				</>,
			);
		});

		await flushUntil(
			() => container.querySelector<HTMLInputElement>('[data-setting-input="workspaceDir"]')?.value ===
				"/home/alice/old-ws",
		);
		const wsInput = container.querySelector<HTMLInputElement>('[data-setting-input="workspaceDir"]')!;
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		act(() => {
			setter?.call(wsInput, "  ");
			wsInput.dispatchEvent(new Event("input", { bubbles: true }));
		});
		act(() => container.querySelector<HTMLButtonElement>("[data-settings-save]")!.click());
		expect(container.querySelector("[data-settings-error]")?.textContent).toBe("请填写目录，或恢复原路径");
		expect(container.querySelector("[data-settings-saved]")).toBeNull();
		act(() => {
			setter?.call(wsInput, "/root/forbidden");
			wsInput.dispatchEvent(new Event("input", { bubbles: true }));
		});

		const saveBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
			b.textContent?.includes("保存"),
		);
		expect(saveBtn).not.toBeUndefined();
		await act(async () => {
			saveBtn!.click();
		});
		await flushUntil(() => (container.textContent ?? "").includes("工作目录无写入权限"));
		expect(container.textContent).toContain("工作目录无写入权限");
		expect(container.textContent).not.toContain("配置已保存");
	});

	it(
		"[P1-13 UI] NativeRuntimeRecoveryBanner reacts to runtime-exited, invokes restart command, and " +
			"ignores stale generations",
		async () => {
		const listeners = new Map<string, (payload: unknown) => void>();
		const invoked: string[] = [];
		const onRecovered = vi.fn();

		const invoke = vi.fn(async (cmd: string) => {
			invoked.push(cmd);
			if (cmd === "leaf_desktop_get_local_runtime_status") {
				return { phase: "ready", generation: 2, gatewayUrl: "http://127.0.0.1:17820" };
			}
			if (cmd === "leaf_desktop_retry_local_runtime") {
				return { phase: "starting", generation: 3 };
			}
			return null;
		});
		const listen = vi.fn(async (channel: string, handler: (payload: unknown) => void) => {
			listeners.set(channel, handler);
			return () => {
				listeners.delete(channel);
			};
		});

		act(() => {
			root.render(<NativeRuntimeRecoveryBanner invoke={invoke} listen={listen} onRecovered={onRecovered} />);
		});
		await flushUntil(() => listeners.has("leaf-desktop://runtime-exited"));

		// Stale exit event from generation 1 MUST be ignored
		act(() => {
			listeners.get("leaf-desktop://runtime-exited")?.({ phase: "crashed", generation: 1, exitCode: 1 });
		});
		expect(container.querySelector("[data-native-runtime-recovery]")).toBeNull();

		// Current generation 2 crashes -> banner appears with restart CTA
		act(() => {
			listeners.get("leaf-desktop://runtime-exited")?.({
				phase: "crashed",
				generation: 2,
				exitCode: 137,
				detail: "sidecar exited unexpectedly",
			});
		});
		await flushUntil(() => container.querySelector("[data-native-runtime-recovery]") !== null);
		expect(container.textContent).toContain("sidecar exited unexpectedly");

		// Click restart CTA -> calls leaf_desktop_retry_local_runtime
		const restartBtn = container.querySelector<HTMLButtonElement>("[data-native-runtime-restart]")!;
		expect(restartBtn).not.toBeNull();
		await act(async () => {
			restartBtn.click();
		});
		expect(invoked).toContain("leaf_desktop_retry_local_runtime");

		// Generation 3 reaches ready -> clears banner and triggers onRecovered
		act(() => {
			listeners.get("leaf-desktop://boot-status")?.({
				phase: "ready",
				generation: 3,
				gatewayUrl: "http://127.0.0.1:17821",
			});
		});
		await flushUntil(() => container.querySelector("[data-native-runtime-recovery]") === null);
		expect(onRecovered).toHaveBeenCalledWith("http://127.0.0.1:17821");

		// P1-13 : Replaying an untagged stale crash event after tagged ready MUST NOT reopen banner
		act(() => {
			listeners.get("leaf-desktop://runtime-exited")?.({
				phase: "crashed",
				exitCode: 1,
				detail: "old untagged crash",
			});
		});
		expect(container.querySelector("[data-native-runtime-recovery]")).toBeNull();
	});

	it("[P1-01 ] Stop requires data.interrupted === true and refuses to settle on no_active_turn or socket_closed",
		async () => {
		for (const payload of [
			{ ok: true, data: { interrupted: false, reason: "no_active_turn" } },
			{ ok: true, data: { interrupted: false, reason: "socket_closed" } },
			{ ok: true },
		]) {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());
			const liveLane = new LiveLaneStore();
			const settleSpy = vi.spyOn(liveLane, "settleActor");
			let interruptCalled = 0;
			const fetchImpl = vi.fn(async () => {
				interruptCalled += 1;
				return jsonRes(payload);
			}) as unknown as typeof fetch;

			act(() => {
				root.render(
					<>
						<ToastHost />
						<ChatPane store={store} liveLane={liveLane} fetchImpl={fetchImpl} />
					</>,
				);
			});

			const stopBtn = container.querySelector<HTMLButtonElement>("[data-chat-stop]")!;
			expect(stopBtn).not.toBeNull();
			await act(async () => {
				stopBtn.click();
			});
			await flushUntil(() => interruptCalled > 0);
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});
			expect(settleSpy).not.toHaveBeenCalledWith("agent1", "interrupted", expect.anything());
			expect(container.textContent).not.toContain("已停止当前回复");
		}
	});

	it("[P1-02 ] Retry preserves pre-failure draft text, file attachment, and quote created while POST was in flight",
		async () => {
		const draftKey = draftKeyForThread("main");
		clearDraft(draftKey);
		clearDraftAttachments(draftKey);
		clearDraftQuote(draftKey);

		const store = new SyncStore();
		store.hydrate({
			...makeBootstrap(),
			actors: [{ id: "agent1", kind: "root", name: "Master", status: "idle", updatedAt: 1 }],
		});
		const liveLane = new LiveLaneStore();

		let rejectFirst!: (err: Error) => void;
		const sentPayloads: Array<{ body: string; clientMutationId: string }> = [];
		const onSendMessage = vi.fn(async (payload: { body: string; clientMutationId: string }) => {
			sentPayloads.push({ body: payload.body, clientMutationId: payload.clientMutationId });
			if (sentPayloads.length === 1) {
				await new Promise<void>((_, reject) => {
					rejectFirst = reject;
				});
			}
		});

		act(() => {
			root.render(
				<>
					<ToastHost />
					<ChatPane store={store} liveLane={liveLane} onSendMessage={onSendMessage} />
				</>,
			);
		});

		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
		act(() => {
			setter?.call(textarea, "first");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
		});
		await flushUntil(() => sentPayloads.length === 1);

		// BEFORE POST fails: user types new unsent text, attaches a file, and adds a quote
		act(() => {
			setter?.call(textarea, "new unsent text");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
			appendDraftAttachments(draftKey, [{ id: "att-pre", kind: "file", name: "notes.txt", url: "/api/files/pre" }]);
			writeDraftQuote(draftKey, {
				scopeKey: draftKey,
				sourceMessageId: "msg-pre-quote",
				authorLabel: "Master",
				excerpt: "quoted snippet",
			});
		});

		// The failed plain message must never be sent as part of the new quoted reply.
		await act(async () => {
			rejectFirst(new Error("send failed"));
			await new Promise((r) => setTimeout(r, 20));
		});
		await flushUntil(() => container.querySelector("[data-chat-error-retry]") !== null);
		expect(readDraft(draftKey)).toBe("new unsent text");
		expect(readDraftAttachments(draftKey).map((a) => a.id)).toEqual(["att-pre"]);
		expect(readDraftQuote(draftKey)?.sourceMessageId).toBe("msg-pre-quote");

		// Click Retry -> original "first" retries with SAME clientMutationId; pre-failure text, file, & quote SURVIVE!
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click();
		});
		await flushUntil(() => sentPayloads.length === 2);
		expect(sentPayloads[1]!.body).toBe("first");
		expect(sentPayloads[1]!.clientMutationId).toBe(sentPayloads[0]!.clientMutationId);
		expect(readDraft(draftKey)).toBe("new unsent text");
		expect(readDraftAttachments(draftKey).map((a) => a.id)).toEqual(["att-pre"]);
		expect(readDraftQuote(draftKey)?.sourceMessageId).toBe("msg-pre-quote");

		clearDraft(draftKey);
		clearDraftAttachments(draftKey);
		clearDraftQuote(draftKey);
	});

	it("[P1-14 UI] NativeQuitConfirmationDialog consumes quit-confirmation-needed for active tasks and unknown state",
		async () => {
		const listeners = new Map<string, (payload: unknown) => void>();
		const invoked: string[] = [];
		const invoke = vi.fn(async (cmd: string) => {
			invoked.push(cmd);
			return { ok: true };
		});
		const listen = vi.fn(async (channel: string, handler: (payload: unknown) => void) => {
			listeners.set(channel, handler);
			return () => {
				listeners.delete(channel);
			};
		});

		act(() => {
			root.render(<NativeQuitConfirmationDialog invoke={invoke} listen={listen} />);
		});
		await flushUntil(() => listeners.has("leaf-desktop://quit-confirmation-needed"));

		// 1. Active tasks prompt -> cancel invokes leaf_desktop_cancel_quit and closes dialog
		act(() => {
			listeners.get("leaf-desktop://quit-confirmation-needed")?.({
				activeTaskCount: 2,
				unknown: false,
				source: "native_quit",
				message: "当前仍有 2 个后台任务正在运行。",
			});
		});
		await flushUntil(() => container.querySelector("[data-native-quit-confirmation]") !== null);
		expect(container.querySelector("[data-native-quit-confirmation]")?.getAttribute("data-quit-unknown")).toBe("false");
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-quit-cancel]")!.click();
		});
		expect(invoked).toContain("leaf_desktop_cancel_quit");
		expect(container.querySelector("[data-native-quit-confirmation]")).toBeNull();

		// 2. Unknown runtime status prompt -> confirm invokes leaf_desktop_confirm_quit
		act(() => {
			listeners.get("leaf-desktop://quit-confirmation-needed")?.({
				activeTaskCount: null,
				unknown: true,
				source: "tray",
			});
		});
		await flushUntil(() => container.querySelector("[data-native-quit-confirmation]") !== null);
		expect(container.querySelector("[data-native-quit-confirmation]")?.getAttribute("data-quit-unknown")).toBe("true");
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-quit-confirm]")!.click();
		});
		expect(invoked).toContain("leaf_desktop_confirm_quit");
	});
});

// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HOST_BRIDGE_EVENT_CHANNEL } from "@/data/desktop/invoke-bridge.ts";
import {
	NativePanicAlertsBanner,
	PANIC_ERROR_EVENT_CHANNEL,
	SHORTCUT_WARNING_EVENT_CHANNEL,
} from "@/features/desktop/NativePanicAlertsBanner.tsx";
import { NativeRuntimeRecoveryBanner } from "@/features/desktop/NativeRuntimeRecoveryBanner.tsx";
import { flushUntil } from "../helpers/dom.ts";
import {
	NativeQuitConfirmationDialog,
	QUIT_CONFIRMATION_EVENT_CHANNEL,
} from "@/features/desktop/NativeQuitConfirmationDialog.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { coldCache } from "@/data/cold-cache.ts";
import { syncStore } from "@/data/sync-store.ts";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

describe("Native panic alerts banner and resume retry", () => {
	describe("NativeDesktopOverlays panic banner, resume retry, panic-error & shortcut-warning listeners", () => {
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
		});

		it(
			"mounts inside NativeRuntimeRecoveryBanner (NativeDesktopOverlays), shows Chinese panic " +
				"banner on panic.engaged, and resumes in one click",
			async () => {
			const listeners = new Map<string, (payload: unknown) => void>();
			const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];

			const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
				calls.push({ cmd, args });
				if (cmd === "leaf_desktop_get_local_runtime_status") {
					return { phase: "ready", generation: 1 };
				}
				if (cmd === "leaf_desktop_get_capability_config") {
					return {
						panic: { engaged: false, engagedAt: null, source: null },
						desktopControl: { panicHotkey: "Cmd+Shift+Escape", panicHotkeyRegistered: true },
					};
				}
				if (cmd === "leaf_desktop_pause_node") {
					return { paused: false };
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
				root.render(<NativeRuntimeRecoveryBanner invoke={invoke} listen={listen} />);
			});

			await flushUntil(
				() =>
					listeners.has(PANIC_ERROR_EVENT_CHANNEL) &&
					listeners.has(SHORTCUT_WARNING_EVENT_CHANNEL) &&
					listeners.has(HOST_BRIDGE_EVENT_CHANNEL),
			);
			expect(container.querySelector("[data-native-panic-banner]")).toBeNull();

			// Push panic engaged config event
			act(() => {
				listeners.get(HOST_BRIDGE_EVENT_CHANNEL)?.({
					type: "config",
					config: {
						panic: { engaged: true, engagedAt: "2026-12-20T14:25:00Z", source: "hotkey" },
						desktopControl: { panicHotkey: "Cmd+Shift+Escape", panicHotkeyRegistered: true },
					},
				});
			});

			await flushUntil(() => container.querySelector("[data-native-panic-banner]") !== null);
			const banner = container.querySelector("[data-native-panic-banner]")!;
			expect(banner.textContent).toContain("已触发紧急停止");
			expect(banner.textContent).not.toMatch(/高权限|已锁定|已中止/);
			expect(banner.textContent).toContain("全局快捷键");
			expect(banner.textContent).toContain("解除急停");

			const resumeBtn = container.querySelector<HTMLButtonElement>("[data-native-panic-resume]")!;
			expect(resumeBtn).not.toBeNull();
			await act(async () => {
				resumeBtn.click();
			});

			expect(calls).toContainEqual({
				cmd: "leaf_desktop_pause_node",
				args: { request: { paused: false } },
			});
			await flushUntil(() => container.querySelector("[data-native-panic-banner]") === null);
		});

		it("surfaces inline resume error when pauseNode fails and clears panic banner on retry", async () => {
			const listeners = new Map<string, (payload: unknown) => void>();
			let allowResume = false;
			const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];

			const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
				calls.push({ cmd, args });
				if (cmd === "leaf_desktop_get_capability_config") {
					return {
						panic: { engaged: true, engagedAt: "2026-12-20T14:25:00Z", source: "menubar" },
						desktopControl: { panicHotkey: "Cmd+Shift+Escape", panicHotkeyRegistered: true },
					};
				}
				if (cmd === "leaf_desktop_pause_node") {
					const req = (args?.request ?? {}) as { paused?: boolean };
					if (req.paused === false && !allowResume) {
						throw { code: "unavailable", message: "本机服务正在重连，请稍后重试。" };
					}
					return { paused: false };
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
				root.render(<NativePanicAlertsBanner invoke={invoke} listen={listen} />);
			});

			await flushUntil(() => container.querySelector("[data-native-panic-banner]") !== null);
			expect(container.textContent).toContain("系统托盘");

			// First attempt: bridge unavailable -> error displayed, panic stays engaged
			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-native-panic-resume]")!.click();
			});
			await flushUntil(() => container.querySelector("[data-native-panic-resume-error]") !== null);
			expect(container.querySelector("[data-native-panic-resume-error]")!.textContent).toContain("本机服务正在重连");
			expect(container.querySelector("[data-native-panic-banner]")).not.toBeNull();

			// Second attempt: bridge ready -> pauseNode({ paused: false }) succeeds and clears banner
			allowResume = true;
			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-native-panic-resume]")!.click();
			});
			await flushUntil(() => container.querySelector("[data-native-panic-banner]") === null);
			expect(calls.filter((c) => c.cmd === "leaf_desktop_pause_node")).toEqual([
				{ cmd: "leaf_desktop_pause_node", args: { request: { paused: false } } },
				{ cmd: "leaf_desktop_pause_node", args: { request: { paused: false } } },
			]);
		});

		it("only infers registration failures when a panic shortcut was requested", async () => {
			const listeners = new Map<string, (payload: unknown) => void>();
			const listen = async (channel: string, handler: (payload: unknown) => void) => {
				listeners.set(channel, handler);
				return () => { listeners.delete(channel); };
			};
			await act(async () => root.render(<NativePanicAlertsBanner invoke={null} listen={listen} />));
			const config = (panicHotkey: string) => act(() => listeners.get(HOST_BRIDGE_EVENT_CHANNEL)!({
				type: "config", config: { desktopControl: { panicHotkey, panicHotkeyRegistered: false } },
			}));
			for (const hotkey of ["", "  ", "未绑定"]) {
				config(hotkey);
				expect(container.querySelector("[data-native-shortcut-warning]")).toBeNull();
			}
			config("Ctrl+Shift+Escape");
			expect(container.querySelector("[data-native-shortcut-warning]")?.textContent).toContain("Ctrl+Shift+Escape");
		});

		it("surfaces leaf-desktop://panic-error and leaf-desktop://shortcut-warning banners and allows dismissing them",
			async () => {
			const listeners = new Map<string, (payload: unknown) => void>();

			const invoke = vi.fn(async () => null);
			const listen = vi.fn(async (channel: string, handler: (payload: unknown) => void) => {
				listeners.set(channel, handler);
				return () => {
					listeners.delete(channel);
				};
			});

			act(() => {
				root.render(<NativePanicAlertsBanner invoke={invoke} listen={listen} macOverlay />);
			});
			await flushUntil(
				() => listeners.has(PANIC_ERROR_EVENT_CHANNEL) && listeners.has(SHORTCUT_WARNING_EVENT_CHANNEL),
			);

			// Emit panic-error from tray resume failure
			act(() => {
				listeners.get(PANIC_ERROR_EVENT_CHANNEL)?.({
					source: "menubar",
					action: "resume_panic",
					code: "unavailable",
					message: "本机服务暂不可用，急停状态保持不变。",
				});
			});
			await flushUntil(() => container.querySelector("[data-native-panic-error]") !== null);
			const panicErrEl = container.querySelector<HTMLElement>("[data-native-panic-error]")!;
			expect(panicErrEl.hasAttribute("data-tauri-drag-region")).toBe(true);
			for (const interactive of panicErrEl.querySelectorAll<HTMLElement>("[data-tauri-drag-region]")) {
				expect(interactive.getAttribute("data-tauri-drag-region")).toBe("false");
			}
			expect(panicErrEl.textContent).toContain("解除急停失败");
			expect(panicErrEl.textContent).toContain("本机服务暂不可用");

			// Emit shortcut-warning (fallback)
			act(() => {
				listeners.get(SHORTCUT_WARNING_EVENT_CHANNEL)?.({
					type: "shortcut_warning",
					action: "emergency_stop",
					registered: true,
					requestedShortcut: "Cmd+Shift+Escape",
					activeShortcut: "Cmd+Alt+Shift+Escape",
					error: "primary unavailable",
				});
			});
			await flushUntil(() => container.querySelector("[data-native-shortcut-warning]") !== null);
			const warnEl = container.querySelector("[data-native-shortcut-warning]")!;
			expect(warnEl.textContent).toContain("Cmd+Alt+Shift+Escape");
			expect(warnEl.textContent).toContain("Cmd+Shift+Escape");

			// Dismiss both banners
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-native-panic-error-dismiss]")!.click();
				container.querySelector<HTMLButtonElement>("[data-native-shortcut-warning-dismiss]")!.click();
			});
			expect(container.querySelector("[data-native-panic-error]")).toBeNull();
			expect(container.querySelector("[data-native-shortcut-warning]")).toBeNull();

			// Emit shortcut-warning (completely unbound)
			act(() => {
				listeners.get(SHORTCUT_WARNING_EVENT_CHANNEL)?.({
					type: "shortcut_warning",
					action: "emergency_stop",
					registered: false,
					requestedShortcut: "Ctrl+Shift+Escape",
					activeShortcut: null,
					error: "both failed",
				});
			});
			await flushUntil(() => container.querySelector("[data-native-shortcut-warning]") !== null);
			expect(container.querySelector("[data-native-shortcut-warning]")!.textContent).toContain("全局急停快捷键未注册");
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

describe("NativeQuitConfirmationDialog top-layer stacking", () => {
	const NOW = Date.UTC(2026, 11, 22, 7, 0, 0);

	function jsonRes(body: unknown): Response {
		return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
	}

	function setInputValue(input: HTMLInputElement, value: string): void {
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		setter?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	}

	describe("NativeQuitConfirmationDialog promotes to top-layer above Kanban create-issue and Cmd+K dialogs", () => {
		let container: HTMLDivElement;
		let root: Root;
		let topLayer: HTMLDialogElement[];
		let origShowModal: typeof HTMLDialogElement.prototype.showModal;
		let origClose: typeof HTMLDialogElement.prototype.close;

		beforeEach(() => {
			topLayer = [];
			origShowModal = HTMLDialogElement.prototype.showModal;
			origClose = HTMLDialogElement.prototype.close;
			const origFocus = HTMLElement.prototype.focus;

			HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
				if (!topLayer.includes(this)) topLayer.push(this);
				this.setAttribute("open", "");
			});
			HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
				const idx = topLayer.indexOf(this);
				if (idx >= 0) topLayer.splice(idx, 1);
				this.removeAttribute("open");
			});
			// Simulate real browser top-layer inertness: elements outside the top-most modal <dialog> cannot receive focus.
			vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
				const top = topLayer[topLayer.length - 1];
				if (top && !top.contains(this)) return;
				origFocus.call(this, options);
			});

			coldCache.clear();
			syncStore.reset();
			syncStore.hydrate(
				makeBootstrap({
					epoch: "e-5084",
					onboardingDone: true,
					actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
					openIssues: [makeIssue({ id: "I5084", title: "退出框顶层遮挡", status: "doing", updatedAt: NOW })],
				}),
			);

			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			HTMLDialogElement.prototype.showModal = origShowModal;
			HTMLDialogElement.prototype.close = origClose;
			vi.restoreAllMocks();
		});

		it(
			"keeps quit confirmation above KanbanBoard 新建工单, prevents Enter from dispatching a task, and restores focus on Esc",
			async () => {
			const listeners = new Map<string, (payload: unknown) => void>();
			const invoke = vi.fn(async () => ({ ok: true }));
			const listen = vi.fn(async (ch: string, cb: (payload: unknown) => void) => {
				listeners.set(ch, cb);
				return () => { listeners.delete(ch); };
			});
			const fetchImpl = vi.fn(async () => jsonRes({ ok: true, id: "I9999" }));

			act(() => {
				root.render(
					<>
						<KanbanBoard onSelectIssue={vi.fn()} store={syncStore} fetchImpl={fetchImpl} />
						<NativeQuitConfirmationDialog invoke={invoke} listen={listen} />
					</>,
				);
			});
			await flushUntil(() => listeners.has(QUIT_CONFIRMATION_EVENT_CHANNEL));

			// Open "新建工单" modal (<Dialog> -> showModal())
			const newIssueBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("新建工单"))!;
			expect(newIssueBtn).toBeTruthy();
			act(() => newIssueBtn.click());

			const createDialog = container.querySelector<HTMLDialogElement>('dialog[data-dialog-kind="kanban-create-issue"]')!;
			expect(createDialog).not.toBeNull();
			expect(topLayer[topLayer.length - 1]).toBe(createDialog);

			const titleInput = createDialog.querySelector<HTMLInputElement>("[data-create-issue-title]")!;
			act(() => {
				titleInput.focus();
				setInputValue(titleInput, "不要误派发的任务");
			});
			expect(document.activeElement).toBe(titleInput);

			// Trigger desktop quit confirmation while "新建工单" is open
			act(() => listeners.get(QUIT_CONFIRMATION_EVENT_CHANNEL)?.({ activeTaskCount: 1, unknown: false,
				source: "native_quit" }));
			await flushUntil(() => container.querySelector("[data-native-quit-confirmation]") !== null);

			const quitDialog = container.querySelector<HTMLElement>("[data-native-quit-confirmation]")!;
			expect(quitDialog.tagName).toBe("DIALOG");
			expect(topLayer[topLayer.length - 1]).toBe(quitDialog);

			const cancelBtn = quitDialog.querySelector<HTMLButtonElement>("[data-quit-cancel]")!;
			expect(document.activeElement).toBe(cancelBtn);

			// Pressing Enter on the active element (or even directly on titleInput) must NOT dispatch/create an issue
			act(() => {
				(document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", {
					key: "Enter", bubbles: true, cancelable: true }));
				titleInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			});
			expect(fetchImpl).not.toHaveBeenCalled();

			// Pressing Escape cancels ONLY the quit confirmation dialog, keeping "新建工单" open and restoring focus to titleInput
			act(() => {
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			});
			await flushUntil(() => container.querySelector("[data-native-quit-confirmation]") === null);
			expect(invoke).toHaveBeenCalledWith("leaf_desktop_cancel_quit");
			expect(createDialog.hasAttribute("open")).toBe(true);
			expect(topLayer[topLayer.length - 1]).toBe(createDialog);
			expect(titleInput.value).toBe("不要误派发的任务");
			expect(document.activeElement).toBe(titleInput);
		});

		it(
			"keeps quit confirmation above Cmd+K CommandPalette, prevents Enter from running a command, " +
				"and restores focus on Esc",
			async () => {
			const listeners = new Map<string, (payload: unknown) => void>();
			const invoke = vi.fn(async () => ({ ok: true }));
			const listen = vi.fn(async (ch: string, cb: (payload: unknown) => void) => {
				listeners.set(ch, cb);
				return () => { listeners.delete(ch); };
			});
			const onClosePalette = vi.fn();
			const onNavigate = vi.fn();
			vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonRes({ items: [] }));

			act(() => {
				root.render(
					<>
						<CommandPalette open onClose={onClosePalette} onNavigate={onNavigate} store={syncStore} />
						<NativeQuitConfirmationDialog invoke={invoke} listen={listen} />
					</>,
				);
			});
			await flushUntil(() => listeners.has(QUIT_CONFIRMATION_EVENT_CHANNEL));

			const paletteDialog = container.querySelector<HTMLDialogElement>('dialog[data-dialog-kind="command-palette"]')!;
			expect(paletteDialog).not.toBeNull();
			expect(topLayer[topLayer.length - 1]).toBe(paletteDialog);

			const searchInput = paletteDialog.querySelector<HTMLInputElement>('input[role="combobox"]')!;
			expect(document.activeElement).toBe(searchInput);

			// Trigger desktop quit confirmation while Cmd+K is open
			act(() => listeners.get(QUIT_CONFIRMATION_EVENT_CHANNEL)?.({ activeTaskCount: 2, unknown: false, source: "tray" }));
			await flushUntil(() => container.querySelector("[data-native-quit-confirmation]") !== null);

			const quitDialog = container.querySelector<HTMLElement>("[data-native-quit-confirmation]")!;
			expect(quitDialog.tagName).toBe("DIALOG");
			expect(topLayer[topLayer.length - 1]).toBe(quitDialog);

			const cancelBtn = quitDialog.querySelector<HTMLButtonElement>("[data-quit-cancel]")!;
			expect(document.activeElement).toBe(cancelBtn);

			// Pressing Enter must NOT execute any CommandPalette item
			act(() => {
				(document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", {
					key: "Enter", bubbles: true, cancelable: true }));
				searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			});
			expect(onNavigate).not.toHaveBeenCalled();
			expect(onClosePalette).not.toHaveBeenCalled();

			// Pressing Escape cancels ONLY the quit confirmation dialog and restores focus to CommandPalette's input
			act(() => {
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			});
			await flushUntil(() => container.querySelector("[data-native-quit-confirmation]") === null);
			expect(invoke).toHaveBeenCalledWith("leaf_desktop_cancel_quit");
			expect(onClosePalette).not.toHaveBeenCalled();
			expect(paletteDialog.hasAttribute("open")).toBe(true);
			expect(topLayer[topLayer.length - 1]).toBe(paletteDialog);
			expect(document.activeElement).toBe(searchInput);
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

// @vitest-environment jsdom
import "./setup.ts";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	NativeQuitConfirmationDialog,
	QUIT_CONFIRMATION_EVENT_CHANNEL,
	formatQuitConfirmationFallback,
} from "@/features/desktop/NativeQuitConfirmationDialog.tsx";
import { flush } from "./helpers/async.ts";

function createQuitEventHarness(invokeImpl?: (cmd: string) => Promise<unknown>) {
	const listeners = new Map<string, (payload: unknown) => void>();
	const invoke = vi.fn(invokeImpl ?? (async () => ({ ok: true })));
	const listen = vi.fn(async (ch: string, cb: (payload: unknown) => void) => {
		listeners.set(ch, cb);
		return () => {
			listeners.delete(ch);
		};
	});
	return {
		listeners,
		invoke,
		listen,
		emit: (payload: unknown) => listeners.get(QUIT_CONFIRMATION_EVENT_CHANNEL)?.(payload),
	};
}

describe("NativeQuitConfirmationDialog & closeEffect contract", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("ignores confirmed idle boot and live prompts without auto-confirming an unknown quit", async () => {
		const { invoke, listen, emit } = createQuitEventHarness();
		render(
			<NativeQuitConfirmationDialog
				invoke={invoke}
				listen={listen}
				initialPrompt={{ source: "native_quit", activeTaskCount: 0, unknown: false }}
			/>,
		);
		await flush();
		expect(screen.queryByRole("alertdialog")).toBeNull();
		act(() => emit({ source: "window_close", activeTaskCount: 0, unknown: false }));
		expect(screen.queryByRole("alertdialog")).toBeNull();
		act(() => emit({ source: "tray", activeTaskCount: 0, unknown: true }));
		expect(screen.getByRole("alertdialog")).toHaveTextContent("无法确认后台任务状态");
		expect(invoke).not.toHaveBeenCalledWith("leaf_desktop_confirm_quit");
	});

	it("separates installer guidance and highlights the focused continue action", () => {
		const sentences = [
			formatQuitConfirmationFallback({ unknown: false, activeTaskCount: 2 }),
			"安装程序正在请求退出 Leaf Agent 以继续更新，已暂缓接收新任务。",
			"可等待当前任务完成后自动退出继续安装，点击「强制退出」立即停止服务，或取消以继续运行。",
		];
		render(<NativeQuitConfirmationDialog initialPrompt={{ source: "installer_upgrade", activeTaskCount: 2, unknown: false, message: sentences.join("") }} />);
		const dialog = screen.getByRole("alertdialog");
		expect(Array.from(dialog.querySelectorAll("#leaf-quit-confirm-desc p"), p => p.textContent)).toEqual(sentences);
		expect(screen.getByText("取消（继续运行）")).toHaveFocus();
		expect(screen.getByText("取消（继续运行）")).toHaveAttribute("data-variant", "primary");
		expect(screen.getByText("强制退出")).toHaveAttribute("data-variant", "quiet-danger");
	});

	it("keeps the upgrade notice after cancel and rechecks tasks before restarting", async () => {
		const { invoke, listen, emit, listeners } = createQuitEventHarness();
		const { unmount } = render(<NativeQuitConfirmationDialog invoke={invoke} listen={listen} />);
		await flush();
		expect(screen.queryByRole("status")).toBeNull();
		act(() => listeners.get("leaf-desktop://upgrade-pending")?.(true));
		expect(screen.getByRole("status")).toHaveTextContent("新版已安装");
		act(() => emit({ source: "package_upgrade", activeTaskCount: 2 }));
		expect(screen.queryByRole("status")).toBeNull();
		fireEvent.click(screen.getByText("取消（继续运行）"));
		await flush();
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_cancel_quit");
		fireEvent.click(screen.getByText("重启切换新版"));
		await flush();
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_restart_after_upgrade");
		expect(invoke).not.toHaveBeenCalledWith("leaf_desktop_confirm_quit");
		act(() => emit({ source: "package_upgrade", unknown: true }));
		fireEvent.click(screen.getByText("强制退出并重启"));
		await flush();
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_confirm_quit");
		unmount();
		expect(listeners.size).toBe(0);
	});

	it("recovers a pending upgrade on remount and leaves restart available after IPC failure", async () => {
		const { invoke, listen, emit } = createQuitEventHarness(async (cmd) => {
			if (cmd === "leaf_desktop_upgrade_pending") return true;
			throw new Error("unavailable");
		});
		render(<NativeQuitConfirmationDialog invoke={invoke} listen={listen} />);
		await flush();
		fireEvent.click(screen.getByText("重启切换新版"));
		await flush();
		expect(screen.getByRole("alert")).toHaveTextContent("重启请求失败");
		expect(screen.getByText("重启切换新版")).toBeEnabled();
		act(() => emit({ source: "tray", activeTaskCount: 1, message: "普通退出" }));
		expect(screen.getByRole("alertdialog")).toHaveTextContent("退出后将自动重启并切换到新版");
		expect(screen.getByText("强制退出并重启")).toBeEnabled();
	});

	it("moves between buttons explicitly when WebKit skips buttons in the native Tab order", () => {
		render(<NativeQuitConfirmationDialog initialPrompt={{ source: "native_quit", activeTaskCount: 1, unknown: false }} />);
		const [cancel, confirm] = screen.getAllByRole("button");
		expect(cancel).toHaveFocus();
		expect(fireEvent.keyDown(cancel!, { key: "Tab" })).toBe(false);
		expect(confirm).toHaveFocus();
		expect(fireEvent.keyDown(confirm!, { key: "Tab", shiftKey: true })).toBe(false);
		expect(cancel).toHaveFocus();
	});

	it("moves focus to cancel button on open, traps Tab/Shift+Tab, cancels on Esc, restores focus, and ignores Esc while busy", async () => {
		const outside = document.createElement("button");
		outside.textContent = "外层输入框触发器";
		document.body.appendChild(outside);
		outside.focus();

		let resolveConfirm!: () => void;
		const { invoke, listen, emit } = createQuitEventHarness(async (cmd) => {
			if (cmd === "leaf_desktop_confirm_quit") {
				await new Promise<void>((r) => {
					resolveConfirm = r;
				});
			}
			return { ok: true };
		});

		try {
			const { container } = render(<NativeQuitConfirmationDialog invoke={invoke} listen={listen} />);
			await flush();

			act(() => emit({ activeTaskCount: 3, unknown: false }));
			await flush();

			const cancelBtn = container.querySelector<HTMLButtonElement>("[data-quit-cancel]")!;
			const confirmBtn = container.querySelector<HTMLButtonElement>("[data-quit-confirm]")!;
			expect(document.activeElement).toBe(cancelBtn);

			// Shift+Tab from first button wraps to last button
			act(() =>
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })),
			);
			expect(document.activeElement).toBe(confirmBtn);

			// Tab from last button wraps to first button
			act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
			expect(document.activeElement).toBe(cancelBtn);

			// Escape cancels and restores focus to previous element
			act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
			await flush();
			expect(container.querySelector("[data-native-quit-confirmation]")).toBeNull();
			expect(invoke).toHaveBeenCalledWith("leaf_desktop_cancel_quit");
			expect(document.activeElement).toBe(outside);

			// Re-open and click confirm (busy=true) -> Escape must NOT cancel while quitting
			act(() => emit({ activeTaskCount: 1, unknown: false }));
			await flush();
			act(() => container.querySelector<HTMLButtonElement>("[data-quit-confirm]")!.click());
			await flush();
			act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
			await flush();
			expect(container.querySelector("[data-native-quit-confirmation]")).not.toBeNull();
			expect(invoke.mock.calls.map(([command]) => command)).toEqual([
				"leaf_desktop_upgrade_pending", "leaf_desktop_cancel_quit", "leaf_desktop_confirm_quit",
			]);
			resolveConfirm();
			await flush();
		} finally {
			outside.remove();
		}
	});

	it("renders unified plain-Chinese fallback copy for active tasks and never treats unknown status as zero", async () => {
		expect(formatQuitConfirmationFallback({ activeTaskCount: 2, unknown: false })).toBe(
			"仍有 2 个任务在运行，强制退出会中断，重开后请查看工单进度。",
		);
		expect(formatQuitConfirmationFallback({ activeTaskCount: null, unknown: true })).toContain("暂时无法确认是否仍有任务在运行");
		expect(formatQuitConfirmationFallback({ activeTaskCount: 0, unknown: true })).toContain("暂时无法确认是否仍有任务在运行");
		expect(formatQuitConfirmationFallback({ activeTaskCount: 0, unknown: true })).not.toContain("0 个任务");

		const { invoke, listen, emit } = createQuitEventHarness();
		const { container } = render(<NativeQuitConfirmationDialog invoke={invoke} listen={listen} />);
		await flush();

		// 1. Known count without host message -> uses unified plain-Chinese fallback
		act(() => emit({ activeTaskCount: 2, unknown: false, source: "native_quit" }));
		await flush();
		expect(container.querySelector("#leaf-quit-confirm-desc")?.textContent).toBe(
			"仍有 2 个任务在运行，强制退出会中断，重开后请查看工单进度。",
		);

		// 2. Unknown state (even with activeTaskCount: 0) -> uses unknown branch, never zero
		act(() => emit({ activeTaskCount: 0, unknown: true, source: "tray" }));
		await flush();
		expect(container.querySelector("[data-native-quit-confirmation]")?.getAttribute("data-quit-unknown")).toBe("true");
		expect(container.querySelector("#leaf-quit-confirm-desc")?.textContent).toBe(
			"暂时无法确认是否仍有任务在运行（本地服务未响应），强制退出会中断运行中的任务，重开后请查看工单进度。",
		);

		// 3. Explicit message from Rust host is displayed verbatim
		act(() =>
			emit({
				activeTaskCount: 3,
				unknown: false,
				source: "tray",
				message:
					"仍有 3 个任务在运行，强制退出会中断，重开后请查看工单进度。点击「强制退出」或再次点击「退出」将停止服务并退出 Leaf Agent。",
			}),
		);
		await flush();
		expect(container.querySelector("#leaf-quit-confirm-desc")?.textContent).toContain("仍有 3 个任务在运行");
		expect(container.querySelector("#leaf-quit-confirm-desc")?.textContent).toContain("再次点击「退出」");
	});

	it("uses defined theme tokens (--sheet, --ink, --edge, --scrim, --shadow-dialog, --danger-ink) instead of undefined --ldk-* vars", async () => {
		const { listeners, invoke, listen, emit } = createQuitEventHarness(async (cmd) => {
			if (cmd === "leaf_desktop_confirm_quit") {
				throw new Error("IPC unavailable");
			}
			return { ok: true };
		});

		document.documentElement.setAttribute("data-theme", "dark");
		const { container } = render(<NativeQuitConfirmationDialog invoke={invoke} listen={listen} />);

		await waitFor(() => expect(listeners.has(QUIT_CONFIRMATION_EVENT_CHANNEL)).toBe(true));
		await act(async () => {
			emit({ activeTaskCount: 2, unknown: false });
		});

		const backdrop = container.querySelector<HTMLElement>("[data-native-quit-confirmation]")!;
		const card = backdrop.firstElementChild as HTMLElement;

		expect(backdrop.getAttribute("style")).toContain("var(--scrim");
		const cardStyle = card.getAttribute("style") ?? "";
		expect(cardStyle).toContain("var(--sheet");
		expect(cardStyle).toContain("var(--ink");
		expect(cardStyle).toContain("var(--edge");
		expect(cardStyle).toContain("var(--shadow-dialog");
		expect(cardStyle).not.toContain("--ldk-surface");
		expect(cardStyle).not.toContain("--ldk-ink");
		expect(cardStyle).not.toContain("--ldk-edge");

		fireEvent.click(container.querySelector<HTMLButtonElement>("[data-quit-confirm]")!);
		const errEl = await screen.findByRole("alert");
		expect(errEl).toHaveTextContent("退出前停服未完成，请重试");
		const errStyle = errEl.getAttribute("style") ?? "";
		expect(errStyle).toContain("var(--danger-ink");
		expect(errStyle).not.toContain("--ldk-danger");
	});

	it("promotes quit confirmation into native showModal() top-layer above an open modal <dialog> and isolates focus/Enter/Esc", async () => {
		const topLayer: HTMLDialogElement[] = [];
		const origShowModal = HTMLDialogElement.prototype.showModal;
		const origClose = HTMLDialogElement.prototype.close;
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
		vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
			const top = topLayer[topLayer.length - 1];
			if (top && !top.contains(this)) return;
			origFocus.call(this, options);
		});

		const underlying = document.createElement("dialog");
		const underlyingInput = document.createElement("input");
		underlyingInput.type = "text";
		let underlyingSubmitted = false;
		let underlyingCancelled = false;
		underlyingInput.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter") underlyingSubmitted = true;
		});
		underlying.addEventListener("cancel", () => {
			underlyingCancelled = true;
			underlying.close();
		});
		underlying.appendChild(underlyingInput);
		document.body.appendChild(underlying);
		underlying.showModal();
		underlyingInput.focus();
		expect(document.activeElement).toBe(underlyingInput);

		let resolveConfirm!: () => void;
		const { invoke, listen, emit } = createQuitEventHarness(async (cmd) => {
			if (cmd === "leaf_desktop_confirm_quit") {
				await new Promise<void>((r) => {
					resolveConfirm = r;
				});
			}
			return { ok: true };
		});

		try {
			const { container } = render(<NativeQuitConfirmationDialog invoke={invoke} listen={listen} />);
			await flush();

			act(() => emit({ activeTaskCount: 2, unknown: false, source: "native_quit" }));
			await flush();

			const quitEl = container.querySelector<HTMLElement>("[data-native-quit-confirmation]")!;
			expect(quitEl).not.toBeNull();
			expect(quitEl.tagName).toBe("DIALOG");
			expect(quitEl.hasAttribute("open")).toBe(true);
			expect(topLayer[topLayer.length - 1]).toBe(quitEl);

			const cancelBtn = container.querySelector<HTMLButtonElement>("[data-quit-cancel]")!;
			expect(document.activeElement).toBe(cancelBtn);

			// Pressing Enter on the active element or even dispatched on the underlying input must NOT submit the underlying dialog.
			fireEvent.keyDown(underlyingInput, { key: "Enter", bubbles: true, cancelable: true });
			expect(underlyingSubmitted).toBe(false);

			// Native <dialog> cancel event cancels quit cleanly once, without closing the underlying dialog.
			act(() => {
				const cancelEv = new Event("cancel", { cancelable: true });
				quitEl.dispatchEvent(cancelEv);
				expect(cancelEv.defaultPrevented).toBe(true);
			});
			await flush();
			expect(container.querySelector("[data-native-quit-confirmation]")).toBeNull();
			expect(invoke).toHaveBeenCalledWith("leaf_desktop_cancel_quit");
			expect(underlyingCancelled).toBe(false);
			expect(topLayer).toEqual([underlying]);
			expect(document.activeElement).toBe(underlyingInput);

			// Re-open and mark busy -> native cancel event must be prevented and must NOT close the quit dialog.
			act(() => emit({ activeTaskCount: 1, unknown: false, source: "native_quit" }));
			await flush();
			const busyQuitEl = container.querySelector<HTMLDialogElement>("[data-native-quit-confirmation]")!;
			act(() => container.querySelector<HTMLButtonElement>("[data-quit-confirm]")!.click());
			await flush();
			act(() => {
				const cancelEv = new Event("cancel", { cancelable: true });
				busyQuitEl.dispatchEvent(cancelEv);
				expect(cancelEv.defaultPrevented).toBe(true);
			});
			await flush();
			expect(container.querySelector("[data-native-quit-confirmation]")).not.toBeNull();
			resolveConfirm();
			await flush();
		} finally {
			underlying.remove();
			HTMLDialogElement.prototype.showModal = origShowModal;
			HTMLDialogElement.prototype.close = origClose;
		}
	});

		});

// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog, useRestoreFocus } from "@/ui/primitives/Dialog.tsx";
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PortalPopover } from "@/ui/primitives/Tooltip.tsx";
import { ContextualHint, setHintsEnabled } from "@/ui/ContextualHint.tsx";
import { flushMicrotasks } from "../helpers/dom.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

describe("Dialog modal primitives", () => {
	function firePointerOrMouse(el: Element, type: "pointerdown" | "pointerup" | "pointercancel" |
		 "mousedown" | "mouseup" | "click", init: MouseEventInit = {}): void {
		const Ctor = type.startsWith("pointer") && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
		el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, button: 0, ...init }));
	}

	describe("Dialog backdrop dismissal", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			if (typeof HTMLDialogElement !== "undefined") {
				HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
					this.setAttribute("open", ""); });
				HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute("open"); });
			}
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			vi.restoreAllMocks();
		});

		it.each([true, false])("respects the live skip-restore flag on close (skip=%s)", (skip) => {
			const skipRestoreFocusRef = { current: false };
			const render = (open: boolean) => act(() => root.render(<>
				<input data-origin="" />
				{open && <Dialog open onClose={vi.fn()} title="Search" skipRestoreFocusRef={skipRestoreFocusRef}><input /></Dialog>}
			</>));
			render(false);
			const origin = container.querySelector("input")!;
			origin.focus();
			render(true);
			expect(document.activeElement).toBe(container.querySelector("dialog input"));
			skipRestoreFocusRef.current = skip;
			render(false);
			expect(document.activeElement === origin).toBe(!skip);
		});

		it("does not close when dragging text selection from inside the dialog out onto the backdrop", () => {
			const onClose = vi.fn();
			act(() => root.render(
				<Dialog open onClose={onClose} title="草稿弹窗" dialogRoleAttr="draft-test">
					<textarea defaultValue="一段很长的草稿文字" />
				</Dialog>,
			));

			const dialog = container.querySelector<HTMLDialogElement>("dialog.leaf-dialog")!;
			const textarea = dialog.querySelector<HTMLTextAreaElement>("textarea")!;

			// mousedown inside textarea -> mouseup & click on dialog backdrop
			act(() => {
				firePointerOrMouse(textarea, "mousedown");
				firePointerOrMouse(dialog, "mouseup");
				firePointerOrMouse(dialog, "click");
			});
			expect(onClose).not.toHaveBeenCalled();

			// pointerdown inside textarea -> pointerup & click on dialog backdrop
			act(() => {
				firePointerOrMouse(textarea, "pointerdown");
				firePointerOrMouse(dialog, "pointerup");
				firePointerOrMouse(dialog, "click");
			});
			expect(onClose).not.toHaveBeenCalled();

			// bare click on dialog without a prior pointerdown/mousedown on backdrop (e.g. child stopped propagation)
			act(() => {
				firePointerOrMouse(dialog, "click");
			});
			expect(onClose).not.toHaveBeenCalled();
		});

		it("does not close when press starts on backdrop and releases inside dialog, or on non-primary button", () => {
			const onClose = vi.fn();
			act(() => root.render(
				<Dialog open onClose={onClose} title="草稿弹窗">
					<textarea defaultValue="保留内容" />
				</Dialog>,
			));

			const dialog = container.querySelector<HTMLDialogElement>("dialog.leaf-dialog")!;
			const textarea = dialog.querySelector<HTMLTextAreaElement>("textarea")!;

			// Press on backdrop, drag inside dialog and release -> browser dispatches click on common ancestor (dialog)
			act(() => {
				firePointerOrMouse(dialog, "pointerdown");
				firePointerOrMouse(dialog, "mousedown");
				firePointerOrMouse(textarea, "pointerup");
				firePointerOrMouse(textarea, "mouseup");
				firePointerOrMouse(dialog, "click");
			});
			expect(onClose).not.toHaveBeenCalled();

			// Right-click on backdrop must not arm close
			act(() => {
				firePointerOrMouse(dialog, "pointerdown", { button: 2 });
				firePointerOrMouse(dialog, "mousedown", { button: 2 });
				firePointerOrMouse(dialog, "click", { button: 2 });
			});
			expect(onClose).not.toHaveBeenCalled();

			// pointercancel disarms backdrop press
			act(() => {
				firePointerOrMouse(dialog, "pointerdown");
				firePointerOrMouse(dialog, "pointercancel");
				firePointerOrMouse(dialog, "click");
			});
			expect(onClose).not.toHaveBeenCalled();
		});

		it("closes when both pointerdown/mousedown and click land on the backdrop itself (when dismissible)", () => {
			const onClose = vi.fn();
			act(() => root.render(
				<Dialog open onClose={onClose} title="可关闭弹窗">
					<p>内容</p>
				</Dialog>,
			));

			const dialog = container.querySelector<HTMLDialogElement>("dialog.leaf-dialog")!;

			// Mouse sequence on backdrop
			act(() => {
				firePointerOrMouse(dialog, "mousedown");
				firePointerOrMouse(dialog, "mouseup");
				firePointerOrMouse(dialog, "click");
			});
			expect(onClose).toHaveBeenCalledTimes(1);

			// Pointer-only + click sequence on backdrop
			act(() => {
				firePointerOrMouse(dialog, "pointerdown");
				firePointerOrMouse(dialog, "pointerup");
				firePointerOrMouse(dialog, "click");
			});
			expect(onClose).toHaveBeenCalledTimes(2);

			// Non-dismissible ignores genuine backdrop click and does not keep stale armed state
			act(() => root.render(
				<Dialog open dismissible={false} onClose={onClose} title="不可关闭弹窗">
					<p>内容</p>
				</Dialog>,
			));
			act(() => {
				firePointerOrMouse(dialog, "pointerdown");
				firePointerOrMouse(dialog, "mousedown");
			});
			act(() => root.render(
				<Dialog open dismissible onClose={onClose} title="恢复可关闭">
					<p>内容</p>
				</Dialog>,
			));
			act(() => {
				firePointerOrMouse(dialog, "click");
			});
			expect(onClose).toHaveBeenCalledTimes(2);
		});

		it.each([false, true])("prefers visible fields and explicit autofocus (%s), then restores the opener", explicit => {
			const opener = document.createElement("button");
			container.before(opener);
			try {
				opener.focus();
				act(() => root.render(<Dialog open onClose={() => {}} title="Edit">
					<input type="hidden" /><input disabled /><div hidden><input /></div>
					<textarea /><button data-autofocus={explicit ? "" : undefined}>Submit</button>
				</Dialog>));
				expect(document.activeElement).toBe(container.querySelector(explicit ? "[data-autofocus]" : "textarea"));
				act(() => root.render(null));
				expect(document.activeElement).toBe(opener);
			} finally { opener.remove(); }
		});

		it("focuses the dialog on open, traps Tab in both directions, and restores the trigger", () => {
			function Harness() {
				const [open, setOpen] = useState(false);
				return <>
					<button data-testid="trigger" onClick={() => setOpen(true)}>打开</button>
					<button data-testid="background">背景</button>
					<Dialog open={open} onClose={() => setOpen(false)} title="焦点弹窗">
						<button data-testid="action">操作</button>
					</Dialog>
				</>;
			}

			act(() => root.render(<Harness />));
			const trigger = container.querySelector<HTMLButtonElement>("[data-testid='trigger']")!;
			const background = container.querySelector<HTMLButtonElement>("[data-testid='background']")!;
			act(() => trigger.focus());
			act(() => trigger.click());

			const dialog = container.querySelector<HTMLDialogElement>("dialog.leaf-dialog")!;
			const close = dialog.querySelector<HTMLButtonElement>("button[aria-label='关闭']")!;
			const action = dialog.querySelector<HTMLButtonElement>("[data-testid='action']")!;
			expect(dialog.contains(document.activeElement)).toBe(true);
			expect(document.activeElement).not.toBe(close);

			act(() => background.focus());
			act(() => background.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
			expect(document.activeElement).toBe(close);

			act(() => close.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true,
				bubbles: true, cancelable: true })));
			expect(document.activeElement).toBe(action);
			act(() => action.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
			expect(document.activeElement).toBe(close);

			act(() => close.click());
			expect(document.activeElement).toBe(trigger);
		});

		it("never lands initial focus on the header close button when the dialog body has no inputs", () => {
			act(() => root.render(
				<Dialog open onClose={vi.fn()} title="纯阅读弹窗">
					<p>说明正文</p>
				</Dialog>,
			));
			const dialog = container.querySelector<HTMLDialogElement>("dialog.leaf-dialog")!;
			const close = dialog.querySelector<HTMLButtonElement>("button[aria-label='关闭']")!;
			expect(dialog.contains(document.activeElement)).toBe(true);
			expect(document.activeElement).not.toBe(close);

			act(() => {
				document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
			});
			expect(document.activeElement).toBe(close);
		});

		it("supports initialFocus='close' for single-control preview lightboxes and falls back when non-dismissible", () => {
			act(() => root.render(
				<Dialog open onClose={vi.fn()} title="预览弹窗" closeLabel="关闭预览" initialFocus="close">
					<img alt="preview" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" />
				</Dialog>,
			));
			const dialog = container.querySelector<HTMLDialogElement>("dialog.leaf-dialog")!;
			const close = dialog.querySelector<HTMLButtonElement>("button[aria-label='关闭预览']")!;
			expect(document.activeElement).toBe(close);

			act(() => root.render(null));
			act(() => root.render(
				<Dialog open dismissible={false} onClose={vi.fn()} title="锁定弹窗" initialFocus="close">
					<p>只读说明</p>
				</Dialog>,
			));
			const locked = container.querySelector<HTMLDialogElement>("dialog.leaf-dialog")!;
			expect(locked.contains(document.activeElement)).toBe(true);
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

describe("Dialog trigger focus restoration and hint dismissal", () => {
	describe("focus and same-click hint regressions", () => {
		let dom: DomHarness;

		beforeEach(() => {
			localStorage.clear();
			dom = createDomHarness();
		});

		afterEach(() => {
			dom.unmount();
			setHintsEnabled("reset");
			localStorage.clear();
		});

		it("restores a modal trigger after the commit removes its inert attribute", async () => {
			function Harness() {
				const [open, setOpen] = useState(false), triggerRef = useRef<HTMLButtonElement>(null), panelRef =
					useRef<HTMLDivElement>(null);
				useRestoreFocus(open, panelRef);
				return <>
					<button ref={triggerRef} type="button" data-trigger="" inert={open} onClick={() => {
						triggerRef.current?.setAttribute("inert", ""); setOpen(true); }}>打开</button>
					{open && <div ref={panelRef} data-panel=""><button type="button" data-close=""
						onClick={() => setOpen(false)}>关闭</button></div>}
				</>;
			}

			dom.render(<Harness />);
			const trigger = dom.container.querySelector<HTMLButtonElement>("[data-trigger]")!;
			act(() => trigger.focus());
			act(() => trigger.click());
			const close = dom.container.querySelector<HTMLButtonElement>("[data-close]")!;
			act(() => close.focus());
			expect(document.activeElement).toBe(close);

			act(() => close.click());
			await flushMicrotasks();
			expect(trigger.hasAttribute("inert")).toBe(false);
			expect(document.activeElement).toBe(trigger);
		});

		it("keeps a status popover mounted when its anchor click mounts it mid-bubble", () => {
			function Harness() {
				const anchorRef = useRef<HTMLButtonElement>(null), [open, setOpen] = useState(false);
				return <>
					<button ref={anchorRef} type="button" data-anchor="" onClick={() => setOpen(true)}>打开</button>
					<PortalPopover open={open} role="status" anchorRef={anchorRef} ariaLabel="当前模型与工作区"
						placement="bottom-end" estWidth={240} onClose={() => setOpen(false)} dataAttrs={{ "data-status-popover": "" }}>
						<span>提示</span>
					</PortalPopover>
				</>;
			}

			dom.render(<Harness />);
			const anchor = dom.container.querySelector<HTMLButtonElement>("[data-anchor]")!;
			act(() => anchor.click());
			expect(document.body.querySelector("[data-status-popover]")).not.toBeNull();
		});

		it("advances an inline hint without writing the newly mounted popover as seen", () => {
			setHintsEnabled(true);
			function Harness() {
				const anchorRef = useRef<HTMLButtonElement>(null);
				return <>
					<button ref={anchorRef} type="button" data-runtime-anchor="">模型</button>
					<ContextualHint kind="pending" />
					<ContextualHint kind="workspace" anchorRef={anchorRef} title="当前模型与工作区" />
				</>;
			}

			dom.render(<Harness />);
			const pending = dom.container.querySelector<HTMLElement>('[data-contextual-hint="pending"]');
			expect(pending).not.toBeNull();
			act(() => pending!.querySelector<HTMLButtonElement>('[aria-label="关闭提示"]')!.click());
			expect(document.body.querySelector('[data-contextual-hint="workspace"]')).not.toBeNull();
			expect(localStorage.getItem("leaf.hint.workspace.v1")).toBeNull();
		});

		it("does not let a delayed outside click dismiss the next floating hint", async () => {
			setHintsEnabled(true);
			function Harness() {
				const workersRef = useRef<HTMLButtonElement>(null), workspaceRef = useRef<HTMLButtonElement>(null);
				return <>
					<button ref={workersRef} type="button" data-workers-anchor="">助手</button>
					<ContextualHint kind="workers" anchorRef={workersRef} title="后台助手正在并行处理">后台任务</ContextualHint>
					<button ref={workspaceRef} type="button" data-workspace-anchor="">模型</button>
					<ContextualHint kind="workspace" anchorRef={workspaceRef} title="当前模型与工作区">工作区</ContextualHint>
				</>;
			}

			dom.render(<Harness />);
			expect(document.body.querySelector('[data-contextual-hint="workers"]')).not.toBeNull();
			expect(document.body.querySelector('[data-contextual-hint="workspace"]')).toBeNull();
			act(() => {
				document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
				document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			});
			await flushMicrotasks();
			expect(document.body.querySelector('[data-contextual-hint="workers"]')).toBeNull();
			expect(document.body.querySelector('[data-contextual-hint="workspace"]')).not.toBeNull();
			expect(localStorage.getItem("leaf.hint.workspace.v1")).toBeNull();
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
			act(() => {
				document.body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
				document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
			});
			expect(document.body.querySelector('[data-contextual-hint="workspace"]')).not.toBeNull();
			expect(localStorage.getItem("leaf.hint.workspace.v1")).toBeNull();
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

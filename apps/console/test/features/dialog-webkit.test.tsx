// @vitest-environment jsdom
import { act, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Dialog } from "@/ui/primitives/Dialog.tsx";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

let dom: DomHarness;
beforeEach(() => { dom = createDomHarness(); });
afterEach(() => { dom.unmount(); vi.useRealTimers(); });

function cancel() {
	const event = new Event("cancel", { cancelable: true });
	act(() => { dom.container.querySelector("dialog")!.dispatchEvent(event); });
	expect(event.defaultPrevented).toBe(true);
}

it("keeps native cancel and Escape inside the same composition even across rerenders", () => {
	vi.useFakeTimers();
	const close = vi.fn();
	const render = () => dom.render(<Dialog open title="Search" onClose={() => close()}>
		<input onKeyDown={e => { if (e.key === "Escape") close(); }} />
	</Dialog>);
	render();
	const field = dom.container.querySelector("input")!;
	const key = (init: KeyboardEventInit) => act(() => {
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init }));
	});
	act(() => { field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
	render();
	key({});
	cancel();
	act(() => { field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
	render();
	vi.advanceTimersByTime(65);
	key({});
	cancel();
	for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
		vi.advanceTimersByTime(50);
		key(flags);
		cancel();
	}
	expect(close).not.toHaveBeenCalled();
	vi.advanceTimersByTime(121);
	cancel();
	expect(close).toHaveBeenCalledOnce();
});

it.each([false, true])("restores the pointer trigger when WebKit did not focus the button (shell focused=%s)", async shellFocus => {
	function Harness() {
		const [open, setOpen] = useState(false);
		return <div tabIndex={-1}>
			<button onClick={() => setOpen(true)}><svg /></button>
			<Dialog open={open} title="Search" onClose={() => setOpen(false)}><input /></Dialog>
		</div>;
	}
	dom.render(<Harness />);
	const trigger = dom.container.querySelector("button")!;
	if (shellFocus) trigger.parentElement!.focus();
	act(() => {
		trigger.querySelector("svg")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
		trigger.click();
	});
	expect(document.activeElement).toBe(dom.container.querySelector("input"));
	cancel();
	await act(async () => {});
	expect(document.activeElement).toBe(trigger);
});

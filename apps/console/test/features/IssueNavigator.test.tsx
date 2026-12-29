// @vitest-environment jsdom
import { act, render, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CollaborationDrawer } from "@/ui/feedback/CollaborationDrawer.tsx";
import { useIssueStepShortcuts } from "@/features/issue/IssueNavigator.tsx";

afterEach(() => vi.useRealTimers());

it.each([
	{ role: "dialog", "aria-modal": "false" },
	{ "data-layout": "dominant", "data-artifacts-open": "true" },
	{ "data-artifacts-pane": "", "data-dominant": "true" },
])("blocks queued and new issue steps beneath %o", attributes => {
	vi.useFakeTimers();
	const select = vi.fn();
	const view = renderHook(() => useIssueStepShortcuts({ prevId: "prev", nextId: "next", position: 2, total: 3 }, select));
	const overlay = document.createElement("aside");
	for (const [key, value] of Object.entries(attributes)) overlay.setAttribute(key, value);
	const press = (key: string) => window.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }));
	try {
		expect(press("j")).toBe(false);
		document.body.append(overlay);
		act(() => { vi.advanceTimersByTime(60); });
		expect(press("k")).toBe(true);
		act(() => { vi.advanceTimersByTime(60); });
		expect(select).not.toHaveBeenCalled();
		overlay.remove();
		expect(press("k")).toBe(false);
		act(() => { vi.advanceTimersByTime(60); });
		expect(select).toHaveBeenCalledWith("prev");
	} finally { overlay.remove(); view.unmount(); }
});

it.each([true, false])("does not navigate behind the collaboration drawer (modal=%s)", modal => {
	vi.useFakeTimers();
	const select = vi.fn();
	function Harness({ open }: { open: boolean }) {
		useIssueStepShortcuts({ prevId: "prev", nextId: "next", position: 2, total: 3 }, select);
		return <CollaborationDrawer open={open} modal={modal} actors={[]} onClose={() => {}} />;
	}
	const view = render(<Harness open />);
	try {
		const drawer = view.getByRole("dialog");
		drawer.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
		act(() => { vi.advanceTimersByTime(60); });
		expect(select).not.toHaveBeenCalled();
		view.rerender(<Harness open={false} />);
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "j" }));
		act(() => { vi.advanceTimersByTime(60); });
		expect(select).toHaveBeenCalledWith("next");
	} finally { view.unmount(); }
});

// @vitest-environment jsdom
import "./desktop/setup.ts";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LocalOnboardingTour from "@/features/chat/LocalOnboardingTour.tsx";
import { ContextualHint } from "@/ui/ContextualHint.tsx";

const key = "leaf.onboarding.tour.v1";

function Home() {
	return <>
		<div data-inbox-rail="">
			<button data-rail-search="" />
			<button data-inbox-tab="pending" />
		</div>
		<div data-unified-composer="main"><textarea /></div>
		<ContextualHint kind="pending">pending</ContextualHint>
		<LocalOnboardingTour />
	</>;
}

describe("first local chat visit", () => {
	beforeEach(() => {
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			return new DOMRect(8, this.hasAttribute("data-unified-composer") ? 600 : 40, 160, 32);
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
		localStorage.removeItem(key);
	});

	it.each([["MacIntel", "⌘K"], ["Win32", "Ctrl+K"]])("anchors the three hints without stealing focus on %s", (platform, shortcut) => {
		vi.spyOn(window.navigator, "platform", "get").mockReturnValue(platform);
		const view = render(<Home />);
		const hint = within(screen.getByRole("complementary"));
		const input = screen.getByRole("textbox");
		input.focus();
		expect(hint.getByText("1 / 3")).toBeVisible();
		expect(input.parentElement).toHaveAttribute("data-tour-target");
		expect(screen.queryByText("pending")).toBeNull();
		const next = hint.getByRole("button", { name: "下一步" });
		fireEvent.keyDown(next, { key: " " });
		fireEvent.click(next);
		expect(hint.getByText("2 / 3")).toBeVisible();
		expect(view.container.querySelector("[data-inbox-tab]")).toHaveAttribute("data-tour-target");
		fireEvent.click(next);
		expect(hint.getByText("3 / 3")).toBeVisible();
		expect(view.container.querySelector("[data-rail-search]")).toHaveAttribute("data-tour-target");
		expect(hint.getByText(`随时按 ${shortcut} 搜全局工单、交付物与导入的旧会话。`)).toBeVisible();
		fireEvent.click(hint.getByRole("button", { name: "知道了" }));
		expect(input).toHaveFocus();
		expect(view.container.querySelector("[data-tour-target]")).toBeNull();
		expect(screen.queryByRole("complementary")).toBeNull();
		view.unmount();
		render(<Home />);
		expect(screen.queryByRole("complementary")).toBeNull();
		expect(screen.getByText("pending")).toBeVisible();
	});

	it.each(["skip", "input", "composition", "typing"])("removes the hint immediately on %s", action => {
		render(<Home />);
		const input = screen.getByRole("textbox");
		expect(screen.getByRole("complementary")).toBeVisible();
		if (action === "skip") fireEvent.click(screen.getByText("跳过"));
		if (action === "input") fireEvent.input(input, { target: { value: "hello" } });
		if (action === "composition") fireEvent.compositionStart(input);
		if (action === "typing") fireEvent.keyDown(input, { key: "a" });
		expect(screen.queryByRole("complementary")).toBeNull();
		expect(screen.queryByText("pending")).toBeNull();
		expect(localStorage.getItem(key)).toBe("1");
	});

	it("uses the visible mobile search control instead of a keyboard shortcut on coarse pointers", () => {
		vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
			matches: query.includes("pointer: coarse"),
			media: query,
			onchange: null,
			addListener: () => undefined,
			removeListener: () => undefined,
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
			dispatchEvent: () => false,
		}));
		render(<Home />);
		const hint = within(screen.getByRole("complementary"));
		const next = hint.getByRole("button", { name: "下一步" });
		fireEvent.click(next);
		fireEvent.click(next);
		expect(hint.getByText("随时点顶部搜索按钮查找全局工单、交付物与导入的旧会话。")).toBeVisible();
		expect(screen.queryByText(/随时按 .*K 搜/)).toBeNull();
	});

	it("waits for the composer and skips a draft that arrived before the tour", () => {
		const view = render(<LocalOnboardingTour />);
		expect(localStorage.getItem(key)).toBeNull();
		view.rerender(<><div data-unified-composer="main"><textarea defaultValue="draft" /></div><LocalOnboardingTour /></>);
		expect(screen.queryByRole("complementary")).toBeNull();
		expect(localStorage.getItem(key)).toBe("1");
	});
});

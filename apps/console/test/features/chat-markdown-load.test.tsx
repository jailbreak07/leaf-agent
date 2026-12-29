// @vitest-environment jsdom
import { Suspense } from "react";
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

it("suspends only the cold message surface, then mounts warm rows synchronously", async () => {
	vi.resetModules();
	const { ChatMarkdown } = await import("@/features/chat/ChatMarkdown.tsx");
	const mount = () => render(<Suspense fallback={<div role="status" />}><ChatMarkdown source="**ready**" /></Suspense>);
	const cold = mount();
	expect(screen.getByRole("status")).toBeTruthy();
	expect((await screen.findByText("ready")).tagName).toBe("STRONG");
	cold.unmount();
	const warm = mount();
	expect(screen.getByText("ready").tagName).toBe("STRONG");
	warm.unmount();
});

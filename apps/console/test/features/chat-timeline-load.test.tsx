// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

it("mounts an empty conversation synchronously, then suspends only for the first populated timeline", async () => {
	vi.resetModules();
	const { ChatTimeline } = await import("@/features/chat/ChatTimeline.tsx");
	const message = { id: "first", role: "assistant" as const, threadId: "main", createdAt: 1, text: "**ready**" };
	const view = (populated: boolean) => <ChatTimeline hasLiveEvents={false} scrollKey="main"
		messages={populated ? [message] : []} emptyText="new conversation" />;
	const cold = render(view(false));
	expect(screen.getByText("new conversation")).toBeTruthy();
	cold.rerender(view(true));
	expect(screen.getByRole("status")).toBeTruthy();
	expect((await screen.findByText("ready")).tagName).toBe("STRONG");
	cold.unmount();
	const warm = render(view(true));
	expect(screen.getByText("ready").tagName).toBe("STRONG");
	warm.unmount();
});

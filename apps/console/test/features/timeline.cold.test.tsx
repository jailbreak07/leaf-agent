// @vitest-environment jsdom
import { fireEvent, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { TurnTraceView } from "@/ui/feedback/TurnTraceView.tsx";
import { preloadRoutePanes } from "@/app/load-core-panes.ts";
import { HOME_LOCATION } from "@/core/state/app-route.ts";
import { useState } from "react";

const loaded = vi.hoisted(() => ({ timeline: false, trace: false }));
vi.mock("@/features/chat/MessageList.tsx", async importOriginal => {
	loaded.timeline = true;
	return importOriginal();
});
vi.mock("@/ui/feedback/TurnTraceBlock.tsx", async importOriginal => {
	loaded.trace = true;
	return importOriginal();
});

it("starts the timeline before data arrives and loads historical trace details only on expansion", async () => {
	expect(loaded.timeline).toBe(false);
	preloadRoutePanes(HOME_LOCATION);
	await waitFor(() => expect(loaded.timeline).toBe(true));
	function History() {
		const [open, setOpen] = useState(false);
		return <TurnTraceView trace={{
			id: "history", issueId: null, live: false, latestSummary: null, streamedTokens: "", startedAt: 100, updatedAt: 200, status: "done",
			steps: [{ id: "read", kind: "tool", status: "done", text: "read", ts: 120, toolName: "read_file" }],
		}} open={open} hasAnswer onToggle={() => setOpen(o => !o)} />;
	}
	const view = render(<History />);
	try {
		const trigger = view.getByRole("button", { name: /1 步/ });
		expect(loaded.trace).toBe(false);
		fireEvent.click(trigger);
		await waitFor(() => expect(view.container.querySelector("[data-turn-trace-step]")).toBeTruthy());
		expect(loaded.trace).toBe(true);
	} finally { view.unmount(); }
});

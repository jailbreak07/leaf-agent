import { beforeAll, expect } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom lacks matchMedia; default to "no preference" so Vitest 4 vi.spyOn(window, "matchMedia") works reliably.
if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
	Object.defineProperty(window, "matchMedia", {
		writable: true,
		configurable: true,
		value: (query: string) => ({
			matches: false,
			media: query,
			onchange: null,
			addListener: () => undefined,
			removeListener: () => undefined,
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
			dispatchEvent: () => false,
		}),
	});
}

// DOM layout tests exercise a warm chat and workspace, including synchronous first-frame
// scroll measurements. The cold import boundary has its own isolated test.
if (typeof document !== "undefined") beforeAll(async () => {
	if (expect.getState().testPath?.includes(".cold.test.")) return;
	const { loadTurnTrace } = await import("@/ui/feedback/TurnTraceView.tsx");
	const { loadTimeline } = await import("@/features/chat/ChatTimeline.tsx");
	const { preloadRefMenu } = await import("@/features/chat/ChatComposer.tsx");
	const { preloadInboxList } = await import("@/features/workbench/InboxRail.tsx");
	const { preloadWorkspaceStage } = await import("@/features/workbench/load-workspace.tsx");
	await Promise.all([loadTurnTrace(), loadTimeline(), preloadRefMenu(), preloadInboxList(), preloadWorkspaceStage()]);
});

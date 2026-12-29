import { beforeAll } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// DOM layout tests exercise a warm chat and workspace, including synchronous first-frame
// scroll measurements. The cold import boundary has its own isolated test.
if (typeof document !== "undefined") beforeAll(async () => {
	const { preloadChatMarkdown } = await import("@/features/chat/ChatMarkdown.tsx");
	const { preloadWorkspaceStage } = await import("@/features/workbench/load-workspace.tsx");
	await Promise.all([preloadChatMarkdown(), preloadWorkspaceStage()]);
});

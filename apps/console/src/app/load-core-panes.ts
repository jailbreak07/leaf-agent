import { preloadWorkspaceStage } from "@/features/workbench/load-workspace.tsx";
import { loadTimeline } from "@/features/chat/ChatTimeline.tsx";
import { parseAppLocation, type AppLocation } from "@/core/state/app-route.ts";
import { preloadable } from "@/ui/lazy-with-reload.ts";
import { installMarkdownRefResolvers } from "./ref-resolvers.ts";

installMarkdownRefResolvers();

const [loadChatPaneModule, ChatPane] = preloadable(() => import("@/features/chat/ChatPane.tsx"), (m) => m.ChatPane);
const [loadBranchConversationModule, BranchConversation] = preloadable(() => import("@/features/chat/BranchConversation.tsx"), (m) => m.BranchConversation);
const [loadIssueDetailPaneModule, IssueDetailPane] = preloadable(() => import("@/features/issue/IssueDetailPane.tsx"), (m) => m.IssueDetailPane);
const [, ArtifactsPane] = preloadable(() => import("@/features/artifacts/ArtifactsPane.tsx"), (m) => m.ArtifactsPane);
const [loadArtifactsLibraryPageModule, ArtifactsLibraryPage] = preloadable(() => import("@/features/artifacts/ArtifactsLibraryPage.tsx"), (m) => m.ArtifactsLibraryPage);

export function preloadIssue() {
	void loadTimeline().catch(() => undefined);
	void loadIssueDetailPaneModule().catch(() => undefined);
	if (typeof window !== "undefined" && window.innerWidth >= 768) void preloadWorkspaceStage().catch(() => undefined);
}

export function preloadRoutePanes(location: AppLocation): void {
	const chat = location.tab === "chat" || location.tab === "overview";
	if (location.tab === "artifacts") void loadArtifactsLibraryPageModule().catch(() => undefined);
	else if (location.tab === "conversations" || (location.tab === "chat" && location.actorId)) void loadBranchConversationModule().catch(() => undefined);
	else if (chat) {
		// The main timeline is needed for every non-empty chat, including the
		// default route without an issue id. Start it with the pane and the data
		// bootstrap so Suspense cannot introduce a post-bootstrap retry delay.
		void loadTimeline().catch(() => undefined);
		void loadChatPaneModule().catch(() => undefined);
		if (location.tab === "overview" && location.issueId) preloadIssue();
	}
}

if (typeof document !== "undefined" && document.head?.querySelector('link[rel="modulepreload"]')) {
	preloadRoutePanes(parseAppLocation(window.location.pathname, window.location.search, window.location.hash).location);
}

export { ArtifactsLibraryPage, ArtifactsPane, BranchConversation, ChatPane, IssueDetailPane };

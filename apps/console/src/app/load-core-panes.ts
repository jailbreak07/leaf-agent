import { preloadWorkspaceStage } from "@/features/workbench/load-workspace.tsx";
import { preloadChatMarkdown } from "@/features/chat/ChatMarkdown.tsx";
import { parseAppLocation, type AppLocation } from "@/core/state/app-route.ts";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";
import type { ComponentType } from "react";

// Retain successful imports across preload and render, but let a failed import retry.
function cachedLoader<T>(load: () => Promise<T>) {
	let pending: Promise<T> | null = null;
	return () => pending ??= load().catch((err) => {
		pending = null;
		throw err;
	});
}

const ensureMarkdownRefResolvers = cachedLoader(() =>
	import("./ref-resolvers.ts").then(({ installMarkdownRefResolvers }) => installMarkdownRefResolvers()),
);
function lazyPane<M, C extends ComponentType<any>>(load: () => Promise<M>, pick: (mod: M) => C) {
	const preload = cachedLoader(() => Promise.all([ensureMarkdownRefResolvers(), load()]).then(([, mod]) => ({ default: pick(mod) })));
	return [preload, lazyWithReload(preload)] as const;
}

const [loadChatPaneModule, ChatPane] = lazyPane(() => import("@/features/chat/ChatPane.tsx"), (m) => m.ChatPane);
const [loadBranchConversationModule, BranchConversation] = lazyPane(() => import("@/features/chat/BranchConversation.tsx"), (m) => m.BranchConversation);
const [loadIssueDetailPaneModule, IssueDetailPane] = lazyPane(() => import("@/features/issue/IssueDetailPane.tsx"), (m) => m.IssueDetailPane);
const [, ArtifactsPane] = lazyPane(() => import("@/features/artifacts/ArtifactsPane.tsx"), (m) => m.ArtifactsPane);
const [loadArtifactsLibraryPageModule, ArtifactsLibraryPage] = lazyPane(() => import("@/features/artifacts/ArtifactsLibraryPage.tsx"), (m) => m.ArtifactsLibraryPage);

function preloadIssue() {
	void loadIssueDetailPaneModule().catch(() => undefined);
	if (typeof window !== "undefined" && window.innerWidth >= 768) void preloadWorkspaceStage().catch(() => undefined);
}
let idleWarmupScheduled = false;
function scheduleIdleIssueDetailWarmup(): void {
	if (idleWarmupScheduled || typeof window === "undefined") return;
	idleWarmupScheduled = true;
	const warm = preloadIssue;
	if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(warm, { timeout: 1500 });
	else if (typeof window.setTimeout === "function") window.setTimeout(warm, 80);
	else warm();
}

export function preloadRoutePanes(location: AppLocation): void {
	const chat = location.tab === "chat" || location.tab === "overview";
	if (chat || location.issueId || location.chatIssueId || location.actorId) void preloadChatMarkdown().catch(() => undefined);
	if (location.tab === "artifacts") void loadArtifactsLibraryPageModule().catch(() => undefined);
	else if (location.tab === "conversations" || (location.tab === "chat" && location.actorId)) void loadBranchConversationModule().catch(() => undefined);
	else if (chat) {
		void loadChatPaneModule().then(scheduleIdleIssueDetailWarmup).catch(() => undefined);
		if (location.tab === "overview" && location.issueId) preloadIssue();
	}
}

if (typeof document !== "undefined" && document.head?.querySelector('link[rel="modulepreload"]')) {
	preloadRoutePanes(parseAppLocation(window.location.pathname, window.location.search, window.location.hash).location);
}

export { ArtifactsLibraryPage, ArtifactsPane, BranchConversation, ChatPane, IssueDetailPane };

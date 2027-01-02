import { useCallback } from "react";
import type { WireActor } from "@/core/protocol/types.ts";
import { actorIssueIds, displayActorName, isRootActor, resolveActorScopedIssueIds } from "@/core/state/actor-label.ts";
import { errorMessage } from "@/core/state/utils.ts";
import { useCollaborationActors, useIssueScopeIds } from "@/data/branch-stream.ts";
import { confirmedChatSeq, stopOrInterruptActor } from "@/data/live-lane.ts";
import { useSyncSlice, type SyncStore } from "@/data/sync-store.ts";
import { CollaborationDrawer } from "@/ui/feedback/CollaborationDrawer.tsx";
import { showToast } from "@/ui/feedback/Toast.tsx";

export function WorkbenchCollaborationDrawer({ modal, selectedIssueId, onClose, onSelectActor, onSelectIssue, onOpenConversations, onStopActor, store }: {
	modal: boolean; selectedIssueId: string | null; onClose: () => void; onSelectActor?: (actorId: string) => void;
	onSelectIssue?: (issueId: string) => void; onOpenConversations?: () => void; onStopActor?: (actor: WireActor) => Promise<void>; store: SyncStore;
}) {
	const scopeIds = useIssueScopeIds(store, selectedIssueId);
	const actors = useCollaborationActors(store, selectedIssueId);
	const issueTitles = useSyncSlice((s) => {
		const map = new Map<string, string>();
		const addTitle = (id: string | null | undefined) => {
			if (!id || map.has(id)) return;
			const title = s.getIssueById(id)?.title;
			if (title) map.set(id, title);
		};
		for (const id of scopeIds) addTitle(id);
		for (const a of actors) for (const id of actorIssueIds(a)) addTitle(id);
		return map;
	}, (a, b) => a.size === b.size && [...a.entries()].every(([k, v]) => b.get(k) === v), store);
	const handleStopActor = useCallback(async (actor: WireActor) => {
		try {
			if (onStopActor) { await onStopActor(actor); return; }
			const stopIssueId = (selectedIssueId ? resolveActorScopedIssueIds(actor, scopeIds)[0] : undefined) ?? actor.issueId ?? actor.issue_id ?? selectedIssueId ?? undefined;
			await stopOrInterruptActor(actor.id, isRootActor(actor) ? { mode: "interrupt", requireActiveTurn: true, issueId: actor.issueId, throughInboxSeq: confirmedChatSeq(store.getThreadMessages(actor.issueId ? `issue:${actor.issueId}` : "main")) } : { mode: "stop", issueId: stopIssueId });
			showToast({ message: `已停止 ${displayActorName(actor.name, actor.id) || actor.id}`, tone: "neutral" });
		} catch (err) {
			showToast({ message: errorMessage(err, "停止任务失败，请稍后重试"), tone: "danger" });
			throw err;
		}
	}, [onStopActor, scopeIds, selectedIssueId, store]);
	return <CollaborationDrawer
		open modal={modal} selectedIssueId={selectedIssueId} scopeIssueIds={selectedIssueId ? scopeIds : undefined} title="活跃后台助手" actors={actors} issueTitles={issueTitles}
		onClose={onClose} onSelectActor={onSelectActor} onSelectIssue={onSelectIssue} onOpenConversations={onOpenConversations} onStopActor={handleStopActor}
	/>;
}

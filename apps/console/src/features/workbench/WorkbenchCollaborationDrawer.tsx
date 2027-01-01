import { useCallback, useMemo } from "react";
import type { WireActor } from "@/core/protocol/types.ts";
import { displayActorName, isRootActor } from "@/core/state/actor-label.ts";
import { errorMessage } from "@/core/state/utils.ts";
import { mergeActorsWithHistory, useRemoteActors } from "@/data/branch-stream.ts";
import { confirmedChatSeq, stopOrInterruptActor } from "@/data/live-lane.ts";
import { useSyncSlice, type SyncStore } from "@/data/sync-store.ts";
import { CollaborationDrawer } from "@/ui/feedback/CollaborationDrawer.tsx";
import { showToast } from "@/ui/feedback/Toast.tsx";

export function WorkbenchCollaborationDrawer({ modal, selectedIssueId, onClose, onSelectActor, onSelectIssue, onOpenConversations, onStopActor, store }: {
	modal: boolean; selectedIssueId: string | null; onClose: () => void; onSelectActor?: (actorId: string) => void;
	onSelectIssue?: (issueId: string) => void; onOpenConversations?: () => void; onStopActor?: (actor: WireActor) => Promise<void>; store: SyncStore;
}) {
	const storeActors = useSyncSlice((s) => s.getActors(), Object.is, store);
	const remoteUrl = selectedIssueId ? `/api/agents?kind=worker&issueId=${encodeURIComponent(selectedIssueId)}&limit=1000` : "/api/agents?kind=worker&limit=24";
	const { actors: remoteWorkers } = useRemoteActors(remoteUrl, `${storeActors.length}:${selectedIssueId ?? ""}`);
	const actors = useMemo(() => mergeActorsWithHistory(storeActors, remoteWorkers), [storeActors, remoteWorkers]);
	const issueTitles = useSyncSlice((s) => {
		const map = new Map<string, string>();
		for (const a of actors) {
			const id = a.issueId ?? a.issue_id, title = id ? s.getIssueById(id)?.title : undefined;
			if (id && title) map.set(id, title);
		}
		return map;
	}, (a, b) => a.size === b.size && [...a.entries()].every(([k, v]) => b.get(k) === v), store);
	const handleStopActor = useCallback(async (actor: WireActor) => {
		try {
			if (onStopActor) { await onStopActor(actor); return; }
			await stopOrInterruptActor(actor.id, isRootActor(actor) ? { mode: "interrupt", requireActiveTurn: true, issueId: actor.issueId, throughInboxSeq: confirmedChatSeq(store.getThreadMessages(actor.issueId ? `issue:${actor.issueId}` : "main")) } : { mode: "stop", issueId: actor.issueId });
			showToast({ message: `已停止 ${displayActorName(actor.name, actor.id) || actor.id}`, tone: "neutral" });
		} catch (err) {
			showToast({ message: errorMessage(err, "停止任务失败，请稍后重试"), tone: "danger" });
			throw err;
		}
	}, [onStopActor, store]);
	return <CollaborationDrawer
		open modal={modal} selectedIssueId={selectedIssueId} title="活跃后台助手" actors={actors} issueTitles={issueTitles}
		onClose={onClose} onSelectActor={onSelectActor} onSelectIssue={onSelectIssue} onOpenConversations={onOpenConversations} onStopActor={handleStopActor}
	/>;
}

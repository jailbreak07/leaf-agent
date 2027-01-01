import { useState, useSyncExternalStore } from "react";
import type { WireArtifactTab, WireIssueDetail, WireIssueSummary } from "@/core/protocol/types.ts";
import { isSameArtifactTarget } from "@/core/state/issue-artifacts.ts";
import { apiFetch } from "@/data/api.ts";
import { coldCache, type ColdCache } from "@/data/cold-cache.ts";
import { issueDetailCacheKey } from "@/data/issue-feeds.ts";
import type { SyncStore } from "@/data/sync-store.ts";
import { Button } from "@/ui/primitives/Button.tsx";

export function CandidatePromotion({ issueId, issue, tab, cache = coldCache, fetchImpl, store }: {
	issueId: string; issue?: WireIssueSummary | null; tab: WireArtifactTab; cache?: ColdCache; fetchImpl?: typeof fetch; store: SyncStore;
}) {
	const key = issueDetailCacheKey(issueId, true), overview = issueDetailCacheKey(issueId);
	const detail = useSyncExternalStore(cb => {
		const a = cache.subscribe(key, cb), b = cache.subscribe(overview, cb);
		return () => { a(); b(); };
	}, () => cache.peek<WireIssueDetail>(key) ?? cache.peek<WireIssueDetail>(overview));
	const [pending, setPending] = useState(false), [error, setError] = useState("");
	const [chosen, setChosen] = useState<number>();
	const tabs = [...(detail?.artifactTabs ?? []), ...(detail?.unsyncedReplyArtifacts ?? [])];
	const author = tabs.find(t => isSameArtifactTarget(t.path, tab.path))?.producedByActorId ?? tab.producedByActorId;
	const epoch = issue?.leadEpoch ?? 0;
	const candidate = (detail?.issueSessions ?? issue?.issueSessions)?.find(s => s.role === "candidate" && s.id === author);
	if (!candidate || candidate.id === issue?.leadActorId || chosen === epoch) return null;
	const promote = async () => {
		setPending(true);
		setError("");
		try {
			await apiFetch(`/api/issues/${encodeURIComponent(issueId)}/lead`, { method: "POST", dbEpoch: store.dbEpoch,
				body: { actorId: candidate.id }, fetchImpl });
			setChosen(epoch);
			cache.invalidate(key);
			cache.invalidate(overview);
		} catch (err) { setError(String(err)); }
		finally { setPending(false); }
	};
	return <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-caption text-muted">
		<Button size="sm" disabled={pending} onClick={promote}>选定此方案继续改</Button>
		<span>切到产出当前样稿的原装会话接着推进，其余候选自动收起</span>
		{error && <span role="alert">{error}</span>}
	</div>;
}

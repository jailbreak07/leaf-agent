import { splitMessageSegments } from "@/core/markdown/message-segments.ts";
import { collectFileRefTargets } from "@/core/state/issue-artifacts.ts";
import { useArtifactMetaByTarget, useStoreArtifactTabsForTargets } from "@/data/artifact-html-cache.ts";
import { useIssueCardMeta } from "@/data/issue-replies.ts";
import { IssueEmbedCard } from "@/ui/markdown/FootnoteRef.tsx";
import type { SyncStore } from "@/data/sync-store.ts";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { useMemo } from "react";

const EmbeddedIssueCard = ({ issueId, alias, store, onRefClick }: { issueId: string; alias?: string; store: SyncStore; onRefClick?: (refTarget: string) => void }) =>
	<IssueEmbedCard {...useIssueCardMeta(issueId, alias, store)} onRefClick={onRefClick} />;

const EMPTY_PATHS: readonly string[] = [];

type MessageBodyProps = { source: string; store: SyncStore; issueId?: string | null; onRefClick?: (refTarget: string) => void; activeArtifactTarget?: string | null };

function MessageSegments({ segments, store, issueId, onRefClick, activeArtifactTarget, artifactMetaByTarget }: Omit<MessageBodyProps, "source"> & {
	segments: ReturnType<typeof splitMessageSegments>; artifactMetaByTarget?: ReturnType<typeof useArtifactMetaByTarget>;
}) {
	return <>
		{segments.map((seg, idx) =>
			seg.kind === "issue_embed"
				? <EmbeddedIssueCard key={`issue-${seg.issueId}-${idx}`} issueId={seg.issueId} alias={seg.alias} store={store} onRefClick={onRefClick} />
				: <MarkdownView key={`md-${idx}`} issueId={issueId} source={seg.text} onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} artifactMetaByTarget={artifactMetaByTarget} />,
		)}
	</>;
}

function MessageBodyWithArtifacts({ segments, fileTargets, store, issueId, onRefClick, activeArtifactTarget }: Omit<MessageBodyProps, "source"> & {
	segments: ReturnType<typeof splitMessageSegments>; fileTargets: readonly string[];
}) {
	const storeTabs = useStoreArtifactTabsForTargets(store, fileTargets);
	const rawArtifactMeta = useArtifactMetaByTarget(storeTabs, fileTargets);
	const artifactMetaByTarget = rawArtifactMeta.size > 0 ? rawArtifactMeta : undefined;
	return <MessageSegments segments={segments} store={store} issueId={issueId} onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} artifactMetaByTarget={artifactMetaByTarget} />;
}

export function MessageBody({ source, store, issueId, onRefClick, activeArtifactTarget = null }: MessageBodyProps) {
	const segments = useMemo(() => splitMessageSegments(source), [source]);
	const fileTargets = useMemo(() => { const out = collectFileRefTargets([source]); return out.length > 0 ? out : EMPTY_PATHS; }, [source]);
	if (fileTargets.length === 0) {
		return <MessageSegments segments={segments} store={store} issueId={issueId} onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} />;
	}
	return <MessageBodyWithArtifacts segments={segments} fileTargets={fileTargets} store={store} issueId={issueId} onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} />;
}

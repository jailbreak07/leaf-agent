import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WireIssueDetail, WireIssueSummary, WireArtifactTab } from "@/core/protocol/types.ts";
import { collectEmbeddedFileRefs, collectIssueArtifactTabs, dedupeArtifactTabs, extractRawArtifactTabs, htmlRequestVersion, isSameArtifactTarget, normalizeArtifactPath, resolveFileArtifactKind } from "@/core/state/issue-artifacts.ts";
import { asRecord, isRawIssueFreshForSummary, positiveInt, readRawUpdatedAt } from "@/core/state/utils.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { isIssueNotFoundError, issueDetailCacheKey, issueDetailPath } from "@/data/issue-feeds.ts";
import type { SyncStore } from "@/data/sync-store.ts";
import { useLatest } from "@/ui/use-latest.ts";

interface IssueArtifactTabSets {
	current: WireArtifactTab[];
	history: WireArtifactTab[];
}

const replyText = (raw: unknown): string => {
	const rec = asRecord(raw), payload = asRecord(rec?.payload);
	return (typeof rec?.text === "string" && rec.text) || (typeof rec?.body === "string" && rec.body) ||
		(typeof rec?.message === "string" && rec.message) || (typeof payload?.text === "string" && payload.text) ||
		(typeof payload?.body === "string" && payload.body) || (typeof payload?.message === "string" && payload.message) || "";
};

function extractReplyArtifactTabs(raw: unknown): WireArtifactTab[] {
	const record = asRecord(raw), replies = record?.replies;
	const byPath = new Map<string, { tab: WireArtifactTab; at: number; order: number }>();
	const addPath = (
		rawPath: string,
		at: number,
		order: number,
		source?: { kind?: unknown; label?: unknown; title?: unknown; updatedAt?: unknown; fileMtime?: unknown },
	) => {
		const path = normalizeArtifactPath(rawPath), prior = byPath.get(path);
		if (prior && prior.at > at) return;
		const basename = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
		const explicitTitle = typeof source?.title === "string" && source.title.trim() ? source.title.trim() : undefined;
		const explicitLabel = typeof source?.label === "string" && source.label.trim() ? source.label.trim() : undefined;
		const fallbackTitle = prior?.tab.title;
		const fallbackLabel = prior?.tab.label && prior.tab.label !== basename ? prior.tab.label : undefined;
		const title = explicitTitle ?? fallbackTitle;
		const label = title || explicitLabel || fallbackLabel || basename;
		const kind = resolveFileArtifactKind(path, source?.kind);
		const updatedAt = positiveInt(source?.updatedAt) ?? prior?.tab.updatedAt;
		const fileMtime = positiveInt(source?.fileMtime) ?? prior?.tab.fileMtime;
		byPath.set(path, {
			at,
			order,
			tab: {
				id: `path:${path}`,
				kind,
				label,
				path,
				...(title ? { title } : {}),
				...(updatedAt !== undefined ? { updatedAt } : {}),
				...(fileMtime !== undefined ? { fileMtime } : {}),
			},
		});
	};
	for (let i = 0; Array.isArray(replies) && i < replies.length; i += 1) {
		const rec = asRecord(replies[i]), text = replyText(replies[i]);
		if (!rec || !text) continue;
		const at = typeof rec.createdAt === "number" ? rec.createdAt : typeof rec.created_at === "number" ? rec.created_at : typeof rec.at === "number" ? rec.at : 0;
		for (const ref of collectEmbeddedFileRefs([text])) {
			addPath(ref.path, at, i, ref.alias ? { label: ref.alias, title: ref.alias } : undefined);
		}
	}
	const unsynced = record?.unsyncedReplyArtifacts;
	if (Array.isArray(unsynced)) for (let i = 0; i < unsynced.length; i += 1) {
		const rec = asRecord(unsynced[i]), path = typeof rec?.path === "string" ? rec.path : "";
		if (path) {
			addPath(path, typeof rec?.replyAt === "number" ? rec.replyAt : 0, (Array.isArray(replies) ? replies.length : 0) + i, {
				kind: rec?.kind,
				label: rec?.label,
				title: rec?.title,
				updatedAt: rec?.updatedAt,
				fileMtime: rec?.fileMtime,
			});
		}
	}
	return [...byPath.values()].sort((a, b) => b.at - a.at || b.order - a.order).map((entry) => entry.tab);
}

function extractDetailArtifactTabs(raw: unknown, fallbackIssue?: WireIssueSummary): IssueArtifactTabSets {
	const rec = asRecord(raw);
	if (!rec) return { current: [], history: [] };
	const nested = asRecord(rec.issue);
	const body = typeof rec.body === "string" ? rec.body : typeof nested?.body === "string" ? nested.body : "";
	const result = typeof rec.result === "string" ? rec.result : typeof nested?.result === "string" ? nested.result : undefined;
	const synthetic = {
		...(fallbackIssue ?? { id: String(rec.id ?? nested?.id ?? ""), title: "", state: "open" as const, priority: 2, updatedAt: 0, hasArtifacts: false, artifactCount: 0, sources: [] }),
		artifactTabs: extractRawArtifactTabs(raw), body, ...(result ? { result } : {}),
	} as WireIssueDetail;
	const current = collectIssueArtifactTabs(synthetic, Infinity);
	const replyTabs = extractReplyArtifactTabs(raw).filter((tab) => !tab.path || !current.some((cur) => isSameArtifactTarget(cur.path, tab.path)));
	// A legacy issue may have no current body after --replace-body. Keep the latest
	// small batch visible so the preview never turns into an empty pane, and put
	// the remaining replies behind the history menu.
	const promoted = current.length > 0 ? current : replyTabs.slice(0, 5);
	const history = current.length > 0 ? replyTabs : replyTabs.slice(5);
	return { current: dedupeArtifactTabs([promoted], Infinity), history: dedupeArtifactTabs([history], Infinity) };
}
function deriveIssueTabs(issue: WireIssueSummary | undefined, detailTabs: readonly WireArtifactTab[] = []): WireArtifactTab[] {
	if (!issue && detailTabs.length === 0) return [];
	return dedupeArtifactTabs([issue ? collectIssueArtifactTabs(issue, Infinity) : [], detailTabs])
		.filter(t => t.kind !== "live_lens" && t.kind !== "worker" && t.id !== "issue");
}

// Merge the summary and the full issue without making a slow detail request delay the tab bar.
export function useIssueArtifactTabs(selectedIssueId: string | null, selectedIssue: WireIssueSummary | undefined, store: SyncStore, dbEpoch: SyncStore["dbEpoch"]) {
	const [detailTabsState, setDetailTabsState] = useState<{ issueId: string; tabs: IssueArtifactTabSets } | null>(null);
	const [notFoundIssueId, setNotFoundIssueId] = useState<string | null>(null);
	const detailVerRef = useRef<{ id: string | null; ts: number | undefined }>({ id: null, ts: undefined });
	const selectedIssueRef = useLatest(selectedIssue);
	const detailInflightRef = useRef<{ id: string; ctrl: AbortController } | null>(null);
	useEffect(() => () => { detailInflightRef.current?.ctrl.abort(); detailInflightRef.current = null; }, [selectedIssueId]);
	useEffect(() => {
		if (!selectedIssueId) { detailVerRef.current = { id: null, ts: undefined }; setDetailTabsState(null); setNotFoundIssueId(null); return; }
		const cacheKey = issueDetailCacheKey(selectedIssueId, true), prevVer = detailVerRef.current;
		const clearNotFound = () => setNotFoundIssueId((p) => (p === selectedIssueId ? null : p));
		const unsubCache = coldCache.subscribe(cacheKey, () => { if (coldCache.peek<unknown>(cacheKey)) clearNotFound(); });
		const summaryAdvanced = prevVer.id === selectedIssueId && prevVer.ts !== undefined && selectedIssue?.updatedAt !== prevVer.ts;
		detailVerRef.current = { id: selectedIssueId, ts: selectedIssue?.updatedAt };
		let cached = coldCache.peek<unknown>(cacheKey);
		if (cached && ((summaryAdvanced && !isRawIssueFreshForSummary(cached, selectedIssue)) || (selectedIssue?.updatedAt && readRawUpdatedAt(cached) > 0 && readRawUpdatedAt(cached) < selectedIssue.updatedAt))) {
			coldCache.invalidate(cacheKey); cached = undefined;
		}
		if (cached) { clearNotFound(); setDetailTabsState({ issueId: selectedIssueId, tabs: extractDetailArtifactTabs(cached, selectedIssue) }); return unsubCache; }
		if (typeof fetch !== "function" || (!summaryAdvanced && detailInflightRef.current?.id === selectedIssueId && !detailInflightRef.current.ctrl.signal.aborted)) return unsubCache;
		detailInflightRef.current?.ctrl.abort();
		const controller = new AbortController();
		detailInflightRef.current = { id: selectedIssueId, ctrl: controller };
		const version = store.getHydrateGen() > 1 ? `gen:${store.getHydrateGen()}|` : undefined;
		coldCache.fetchJson<unknown>(cacheKey, issueDetailPath(selectedIssueId, true), { signal: controller.signal, version })
			.then((data) => {
				if (!controller.signal.aborted) { clearNotFound(); setDetailTabsState({ issueId: selectedIssueId, tabs: extractDetailArtifactTabs(data, selectedIssueRef.current) }); }
			})
			.catch((err: unknown) => {
				if (!controller.signal.aborted && isIssueNotFoundError(err)) setNotFoundIssueId(selectedIssueId);
			})
			.finally(() => { if (detailInflightRef.current?.ctrl === controller) detailInflightRef.current = null; });
		return unsubCache;
	}, [selectedIssueId, selectedIssue, dbEpoch]);
	const isSelectedIssueNotFound = Boolean(selectedIssueId && !selectedIssue && notFoundIssueId === selectedIssueId);
	const activeDetailTabs = detailTabsState?.issueId === selectedIssueId ? detailTabsState.tabs : undefined;
	const derivedIssueTabs = useMemo(() => deriveIssueTabs(selectedIssue, activeDetailTabs?.current ?? []), [selectedIssue, activeDetailTabs?.current]);
	const historicalIssueTabs = useMemo(() => activeDetailTabs?.history ?? [], [activeDetailTabs?.history]);
	const firstHtml = derivedIssueTabs.find(t => t.kind === "html" && (t.url || t.path));
	const prefetchVersion = firstHtml && htmlRequestVersion(firstHtml, selectedIssue?.updatedAt);
	useEffect(() => {
		const controller = new AbortController();
		const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
		if (!selectedIssueId || !firstHtml || connection?.saveData === true) return () => controller.abort();
		void import("@/data/artifact-html-fetch.ts").then(({ prefetchArtifactHtmlDoc, resolveHtmlArtifactUrl }) => {
			if (!controller.signal.aborted && store.dbEpoch === dbEpoch) void prefetchArtifactHtmlDoc(resolveHtmlArtifactUrl(firstHtml), { cache: coldCache, version: prefetchVersion, signal: controller.signal });
		}).catch(() => undefined);
		return () => controller.abort();
	}, [selectedIssueId, firstHtml?.url, firstHtml?.path, prefetchVersion, store, dbEpoch]);
	const resetIssueDetails = useCallback(() => {
		detailInflightRef.current?.ctrl.abort();
		setDetailTabsState(null);
		setNotFoundIssueId(null);
	}, []);
	return { derivedIssueTabs, historicalIssueTabs, isSelectedIssueNotFound, resetIssueDetails };
}

import { useSelectionQuotePosition } from "@/ui/feedback/draft-undo-hooks.ts";
import { useOwnerRailItem } from "@/data/owner-rail.ts";
import { useLatest } from "@/ui/use-latest.ts";
import { createPortal } from "react-dom";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IssueStatusIcon } from "@/ui/primitives/IssueStatusIcon.tsx";
import { Bookmark, Paperclip, RotateCcw } from "lucide-react";
import { scanBareDeliverableProse } from "@/core/markdown/bare-deliverables.ts";
import { classifyRefKind, REF_TOKEN_RE } from "@/core/markdown/ref-core.ts";
import type { WireArtifactTab, WireIssueSummary } from "@/core/protocol/types.ts";
import { actorMatchesIssue, displayActorName, isRootActor } from "@/core/state/actor-label.ts";
import { injectComposerQuote } from "@/core/state/draft-injection.ts";
import { makeQuoteExcerpt } from "@/core/state/draft-quote.ts";
import { draftKeyForIssue } from "@/core/state/drafts.ts";
import { normalizeArtifactPath, collectEmbeddedFileTargets, collectFileRefTargets, collectIssueArtifactTabs, formatArtifactShortPath, isDeliverableTabNew, isSameArtifactTarget, resolveRefAction } from "@/core/state/issue-artifacts.ts";
import { denoiseIssueHistory } from "@/core/state/issue-history.ts";
import {
  isClosedIssue, isIssueDeferred, isIssueFlagged, type IssueClass, resolveInboxMessageSeq,
  resolveResponsibleActorId, statusActionQueueKey, type ReplyAnchor,
} from "@/core/state/issue-classify.ts";
import { formatLocalTime, formatRelativeTime, formatShortMonthDayTime } from "@/core/state/relative-time.ts";
import { summarizeCollaborationPresence } from "@/ui/primitives/CollaborationIcon.tsx";
import { attachHistoricalTurnTraces, filterParsedTurnsByIssue, findLatestMessageTimestamps, parseLiveTurns, reconcileLiveTurns } from "@/core/state/turn-trace.ts";
import { asRecord, cx, definedFields, errorMessage, extractStringList, isAbortError, isRawIssueFreshForSummary, positiveInt, readRawUpdatedAt } from "@/core/state/utils.ts";
import { consumeRumIssueSwitch, recordRumUx } from "@/core/telemetry/rum.ts";
import { getPendingHtmlDocPromise, resolveHtmlArtifactUrl, useArtifactMetaByTarget } from "@/data/artifact-html-cache.ts";
import { coldCache, type ColdCache } from "@/data/cold-cache.ts";
import { useCollaborationActors } from "@/data/branch-stream.ts";
import type { IssueActionPayload } from "@/data/issue-approval.ts";
import { isIssueNotFoundError, issueDetailCacheKey, issueDetailPath, prefetchIssueDetail, selectChatLiveState, useIssueStatus } from "@/data/issue-feeds.ts";
import { isAssistantReply, isVisibleIssueDiscussionMessage, matchesReplyAnchor, mergeIssueMessages, useIssueReplies } from "@/data/issue-replies.ts";
import { liveLane as defaultLiveLane, useActorLiveEvents, type LiveLaneStore } from "@/data/live-lane.ts";
import { shallowEqual, syncStore, type SyncStore, useActorsMap, useFlaggedIssueIds, useIssueById, useSyncSlice, useThreadMessages, useUnreadCutoverAt } from "@/data/sync-store.ts";
import {
  useElementSelection, useMinuteNow, useScrollMemory, useUndoActionQueue,
} from "@/ui/index.ts";
const IssueCodeDiffPanel = lazy(() => import("./IssueCodeDiffPanel.tsx").then(module => ({ default: module.IssueCodeDiffPanel })));
import { IssuePriority, IssueTitle, ParkIssueButton } from "./IssueFields.tsx";
import { IssueHeaderBar, type IssueHeaderBarProps } from "./IssueHeaderBar.tsx";
import { IssueHistorySection } from "./IssueHistorySection.tsx";
import { IssueRelationsPanel } from "./IssueRelationsPanel.tsx";
import { IssueMarkdown, IssueRepliesSection, type IssueRepliesSectionProps } from "./IssueRepliesSection.tsx";
import { normalizeIssueDetail } from "./issue-detail-normalizer.ts";
import { resolveIssueNeighbors, useIssueStepShortcuts } from "./IssueNavigator.tsx";

interface IssueDetailPaneProps extends Omit<IssueHeaderBarProps, "onDeleted" | "isModal" | "stateMeta" | "effectiveIssue" | "backLabel"> {
  variant?: "pane" | "modal"; backLabel?: string; onStepIssue?: (issueId: string) => void; issueOrder?: readonly string[];
  onOpenArtifacts?: (tabs: readonly WireArtifactTab[]) => void; onOpenKanban?: () => void; onOpenCollaboration?: () => void;
  onSelectArtifactTab?: (tab: WireArtifactTab, allTabs: readonly WireArtifactTab[]) => void; activeArtifactTarget?: string | null; onRefClick?: (refTarget: string) => void;
  showReplies?: boolean; renderReplyActions?: IssueRepliesSectionProps["renderReplyActions"]; highlightedReplyId?: string | null;
  replyAnchor?: (ReplyAnchor & { nonce: number }) | null; liveLane?: LiveLaneStore; cache?: ColdCache; className?: string;
}
const EMPTY_ATTACHED_TRACES: ReturnType<typeof attachHistoricalTurnTraces> = { byMessageId: new Map(), standaloneTraces: [] };
const isRawDetailStale = (raw: unknown, summaryVersion?: number): boolean => Boolean(summaryVersion && readRawUpdatedAt(raw) > 0 && readRawUpdatedAt(raw) < summaryVersion);

function rawHasStoreMessage(raw: unknown, sig: string): boolean {
  if (sig === "0:0:") return true;
  const parts = sig.split(":"), maxTs = Number(parts[1]) || 0, lastId = parts.slice(2).join(":").replace(/^inbox:/, ""), replies = asRecord(raw)?.replies;
  return Array.isArray(replies) && replies.some((r) => {
    const o = asRecord(r);
    if (!o) return false;
    const id = String(o.id ?? o.ref ?? o.seq ?? "").replace(/^inbox:/, ""), ts = Number(o.createdAt ?? o.at) || 0;
    return (lastId && id === lastId) || (maxTs > 0 && ts >= maxTs);
  });
}

function IssueWorkerSummary({ issueId, extraChildIds, cache, store, now, onClick }: {
  issueId: string; extraChildIds?: readonly string[]; cache?: ColdCache; store: SyncStore; now: number; onClick: () => void;
}) {
  const issueWorkers = useCollaborationActors(store, issueId, { extraChildIds, cache });
  const { runningCount, waitingCount, totalCount, elapsedLabel } = summarizeCollaborationPresence(issueWorkers, now);
  if (!totalCount) return null;
  const activeCount = runningCount + waitingCount;
  const hasChildOnlyWorkers = issueWorkers.some((a) => !actorMatchesIssue(a, issueId));
  const workerSummary = activeCount
    ? `${activeCount} 个后台任务运行中${elapsedLabel ? ` · 已耗时 ${elapsedLabel}` : ""}${totalCount > activeCount ? `（共派 ${totalCount} 个）` : ""}`
    : `已派过 ${totalCount} 个后台任务`;
  return <button type="button" data-issue-workers-summary="" title={hasChildOnlyWorkers ? "包含子工单后台任务，点击查看详情" : undefined} onClick={onClick}
    className="inline-flex min-h-6 items-center rounded-pill bg-well px-2 text-[11.5px] text-muted transition-colors hover:bg-hover hover:text-ink">{workerSummary}</button>;
}

function IssueDetailContent({
  issueId, variant = "pane", backLabel = "总览", onSelectIssue, onStepIssue, issueOrder, onOpenArtifacts, onOpenKanban, onSelectArtifactTab, mobileMode = false,
  activeArtifactTarget = null, onRefClick, onOpenCollaboration, onSubmitAction, onActionCommitted, showReplies, renderReplyActions, highlightedReplyId: highlightedReplyIdProp = null,
  replyAnchor, store = syncStore, liveLane = defaultLiveLane, cache = coldCache, fetchImpl, className = "", ...headerProps
}: IssueDetailPaneProps) {
  const effectiveShowReplies = showReplies ?? variant === "modal", summary = useIssueById(issueId, store), unreadCutoverAt = useUnreadCutoverAt(store);
  const classify = useIssueStatus(store, liveLane), actorsMap = useActorsMap(store);
  const cacheKey = issueDetailCacheKey(issueId, true), detailPath = issueDetailPath(issueId, true), summaryVersion = summary?.updatedAt;
  const issueMessageSig = useSyncSlice((s) => (effectiveShowReplies ? s.getIssueMessageSig(issueId) : "0:0:"), Object.is, store, effectiveShowReplies ? store.subscribeMessages : () => () => {});
  const hydrateGen = useSyncSlice(s => s.getHydrateGen(), Object.is, store);
  const generation = hydrateGen > 1 ? `gen:${hydrateGen}|` : "";
  const cacheVersion = generation + (summary ? `${summaryVersion ?? ""}|${summary.title ?? ""}|${summary.status ?? summary.state ?? ""}${effectiveShowReplies ? `|${summary.latestUnreadSeq ?? ""}|${issueMessageSig}` : ""}`
    : effectiveShowReplies && issueMessageSig !== "0:0:" ? `||||${issueMessageSig}` : "") || undefined;
  const [rawDetail, setRawDetail] = useState<unknown>(() => { const hit = cache.peek<unknown>(cacheKey); return hit !== undefined && !isRawDetailStale(hit, summaryVersion) ? hit : null; });
  const [loading, setLoading] = useState<boolean>(() => rawDetail === null), [loadError, setLoadError] = useState<string | null>(null);
  const [loadErrorNotFound, setLoadErrorNotFound] = useState(false), [refreshNonce, setRefreshNonce] = useState(0);
  const mountedRef = useRef(true), summaryRef = useLatest(summary), cacheVersionRef = useLatest(cacheVersion), issueMessageSigRef = useLatest(issueMessageSig);
  const inflightRef = useRef<{ key: string; hadSummary: boolean; generation: string; nonce: number; ctrl: AbortController } | null>(null);
  const staleRetryRef = useRef<{ ver: string; count: number }>({ ver: "", count: 0 });
  const switchPerfRef = useRef<{ id: string; t0: number; done: boolean }>({
    id: issueId,
    t0: typeof performance !== "undefined" ? performance.now() : 0,
    done: false,
  });
  if (switchPerfRef.current.id !== issueId) {
    switchPerfRef.current = { id: issueId, t0: typeof performance !== "undefined" ? performance.now() : 0, done: false };
  }
  useEffect(() => {
    const perf = switchPerfRef.current;
    if (perf.done || loading || rawDetail === null || typeof performance === "undefined") return;
    perf.done = true;
    const markedMs = consumeRumIssueSwitch(issueId);
    const ms = markedMs ?? (perf.t0 > 0 ? performance.now() - perf.t0 : 0);
    recordRumUx("issue.switch", ms);
  }, [issueId, loading, rawDetail]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; inflightRef.current?.ctrl.abort(); inflightRef.current = null; };
  }, [cacheKey, cache, fetchImpl]);

  useEffect(() => {
    let cached = cache.peek<unknown>(cacheKey);
    if (cached !== undefined) {
      const stale = isRawDetailStale(cached, summaryVersion), cachedVer = cache.getVersion(cacheKey);
      if (stale || (generation && !String(cachedVer).startsWith(generation))) { cache.invalidate(cacheKey); cached = undefined; }
      else if (cacheVersion !== undefined && cachedVer !== cacheVersion) {
        if (isRawIssueFreshForSummary(cached, summary) && (!effectiveShowReplies || rawHasStoreMessage(cached, issueMessageSig))) cache.set(cacheKey, cached, cache.getEtag(cacheKey), cacheVersion);
        else { cache.invalidateIfStale(cacheKey, cacheVersion); cached = undefined; }
      }
    }
    if (cached !== undefined) {
      setRawDetail((prev: unknown) => (Object.is(prev, cached) ? prev : cached));
      setLoading(false); setLoadError(null); setLoadErrorNotFound(false);
      return;
    }
    const active = inflightRef.current;
    if (active && active.key === cacheKey && !active.ctrl.signal.aborted && !active.hadSummary && active.generation === generation && active.nonce === refreshNonce) return;
    active?.ctrl.abort();
    const controller = new AbortController(), clearGenAtStart = cache.getClearGen();
    inflightRef.current = { key: cacheKey, hadSummary: Boolean(summary), generation, nonce: refreshNonce, ctrl: controller };
    setLoading(true); setLoadError(null); setLoadErrorNotFound(false);
    cache.fetchJson<unknown>(cacheKey, detailPath, { signal: controller.signal, version: generation || undefined, fetchImpl })
      .then((data) => {
        if (inflightRef.current?.ctrl === controller) inflightRef.current = null;
        if (controller.signal.aborted) return;
        const latestSum = summaryRef.current, latestVer = cacheVersionRef.current;
        const staleOrMissingReply = Boolean(latestSum && isRawDetailStale(data, latestSum.updatedAt)) || (effectiveShowReplies && cache.getVersion(cacheKey) !== latestVer && !rawHasStoreMessage(data, issueMessageSigRef.current));
        if (staleOrMissingReply) {
          const retryKey = `${cacheKey}|${latestVer ?? ""}`;
          if (staleRetryRef.current.ver !== retryKey) staleRetryRef.current = { ver: retryKey, count: 0 };
          if (staleRetryRef.current.count < 1) { staleRetryRef.current.count += 1; cache.invalidate(cacheKey); setRefreshNonce((n) => n + 1); return; }
        }
        if (latestVer !== undefined && cache.getVersion(cacheKey) !== latestVer && (!latestSum || isRawIssueFreshForSummary(data, latestSum)) && (!effectiveShowReplies || rawHasStoreMessage(data, issueMessageSigRef.current))) {
          cache.set(cacheKey, data, cache.getEtag(cacheKey), latestVer);
        }
        setRawDetail(data); setLoading(false);
      })
      .catch((err: unknown) => {
        if (inflightRef.current?.ctrl === controller) inflightRef.current = null;
        if (controller.signal.aborted) return;
        if (isAbortError(err)) {
          if (cache.getClearGen() !== clearGenAtStart && mountedRef.current) setRefreshNonce((n) => n + 1);
          return;
        }
        const notFound = isIssueNotFoundError(err);
        setLoadErrorNotFound(notFound);
        setLoadError(notFound ? `未找到工单 ${issueId}` : errorMessage(err, "加载工单详情失败"));
        setLoading(false);
      });
  }, [issueId, cacheKey, detailPath, cache, fetchImpl, cacheVersion, generation, summary, summaryVersion, effectiveShowReplies, issueMessageSig, refreshNonce]);

  const handleActionCommitted = useCallback((payload: IssueActionPayload) => {
    cache.invalidate(issueDetailCacheKey(payload.issueId, false)); cache.invalidate(issueDetailCacheKey(payload.issueId, true));
    if (payload.issueId === issueId && mountedRef.current) setRefreshNonce((n) => n + 1);
    onActionCommitted?.(payload);
  }, [cache, issueId, onActionCommitted]);
  const handleRetryLoad = useCallback(() => {
    staleRetryRef.current.count = 0; cache.invalidate(cacheKey);
    setLoadError(null); setRefreshNonce((n) => n + 1);
  }, [cache, cacheKey]);
  const conn = useSyncSlice((s) => s.getConnectionStatus(), Object.is, store), prevConnRef = useRef(conn);
  useEffect(() => {
    const wasDown = prevConnRef.current !== "open"; prevConnRef.current = conn;
    if (wasDown && conn === "open" && loadError && !loadErrorNotFound) handleRetryLoad();
  }, [conn, loadError, loadErrorNotFound, handleRetryLoad]);

  const detail = useMemo(() => (rawDetail ? normalizeIssueDetail(rawDetail, issueId, summary) : null), [rawDetail, issueId, summary]);
  const firstHtmlUrl = useMemo(() => { const t = collectIssueArtifactTabs(detail ?? summary).find((x) => x.kind === "html"); return t ? resolveHtmlArtifactUrl(t) : null; }, [detail, summary]);

  // Defer Prev/Next neighbor prefetch until active issue + active HTML deliverable finish loading.
  useEffect(() => {
    if (loading || !rawDetail || !issueOrder || issueOrder.length < 2) return;
    const idx = issueOrder.indexOf(issueId);
    if (idx < 0) return;
    const targets = [issueOrder[idx - 1], issueOrder[idx + 1]].filter((n): n is string => Boolean(n && n !== issueId));
    if (!targets.length) return;
    let cancelled = false, cleanup: (() => void) | undefined;
    const controller = new AbortController();
    const version = store.getHydrateGen() > 1 ? `gen:${store.getHydrateGen()}|` : undefined;
    const run = () => { if (!cancelled) for (const n of targets) void prefetchIssueDetail(n, { cache, fetchImpl, includeReplies: true, version, signal: controller.signal }); };
    const schedule = () => {
      if (cancelled) return;
      const w = typeof window !== "undefined" ? (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void }) : null;
      if (w?.requestIdleCallback) { const id = w.requestIdleCallback(run, { timeout: 1500 }); cleanup = () => w.cancelIdleCallback?.(id); }
      else { const t = setTimeout(run, 300); cleanup = () => clearTimeout(t); }
    };
    const pendingHtml = getPendingHtmlDocPromise(cache, firstHtmlUrl);
    if (pendingHtml) void pendingHtml.then(schedule, schedule);
    else schedule();
    return () => { cancelled = true; cleanup?.(); controller.abort(); };
  }, [loading, rawDetail, issueId, issueOrder, cache, fetchImpl, firstHtmlUrl, store]);

  const issueEdges = useSyncSlice(
    (s) => {
      const dependsOn: string[] = [], blocks: string[] = [], children: string[] = [];
      for (const dep of s.issueDeps.values()) {
        if (dep.blockedId === issueId) {
          if (dep.kind === "parent") { if (!children.includes(dep.blockerId)) children.push(dep.blockerId); }
          else if (!dependsOn.includes(dep.blockerId)) dependsOn.push(dep.blockerId);
        } else if (dep.blockerId === issueId && dep.kind !== "parent" && !blocks.includes(dep.blockedId)) blocks.push(dep.blockedId);
      }
      for (const item of s.issues.values()) if (item.parentId === issueId && !children.includes(item.id)) children.push(item.id);
      return { dependsOn, blocks, children };
    },
    (a, b) => shallowEqual(a.dependsOn, b.dependsOn) && shallowEqual(a.blocks, b.blocks) && shallowEqual(a.children, b.children), store, store.subscribeIssues);
  const relations = useMemo(() => {
    const assigneeId = detail?.assigneeId ?? summary?.assigneeId, assigneeActor = assigneeId ? actorsMap.get(assigneeId) : undefined;
    let rootId: string | undefined, delegatedAt: number | null = assigneeActor && actorMatchesIssue(assigneeActor, issueId) && typeof assigneeActor.delegatedAt === "number" && assigneeActor.delegatedAt > 0 ? assigneeActor.delegatedAt : null;
    for (const a of actorsMap.values()) {
      if (!rootId && isRootActor(a)) rootId = a.id;
      if (!assigneeActor || delegatedAt === null) if (actorMatchesIssue(a, issueId) && typeof a.delegatedAt === "number" && a.delegatedAt > (delegatedAt ?? 0)) delegatedAt = a.delegatedAt;
    }
    const assigneeName = !assigneeId ? undefined : displayActorName(assigneeActor?.name ?? assigneeId, assigneeId);
    const liveActorId = resolveResponsibleActorId(detail ?? summary ?? null, actorsMap, rootId);
    return { ...issueEdges, assigneeName, liveActorId, liveActorRunning: !!liveActorId && actorsMap.get(liveActorId)?.status === "running", delegatedAt };
  }, [issueEdges, actorsMap, detail, summary, issueId]);

  const dependsOn = useMemo(() => extractStringList(relations.dependsOn, detail?.blockedBy), [relations.dependsOn, detail?.blockedBy]);
  const blocks = useMemo(() => extractStringList(relations.blocks, detail?.blocks), [relations.blocks, detail?.blocks]);
  const children = useMemo(() => extractStringList(relations.children, detail?.children), [relations.children, detail?.children]);

  const flaggedIds = useFlaggedIssueIds(), isSummaryNewer = Boolean(detail && summary && (summary.updatedAt ?? 0) > (detail.updatedAt ?? 0)), isDetailNewer = Boolean(detail && summary && (detail.updatedAt ?? 0) > (summary.updatedAt ?? 0));
  const effectiveIssue: WireIssueSummary | undefined = useMemo(() => {
    const withFlag = (it: WireIssueSummary | undefined) => (it && it.flagged === undefined && flaggedIds.has(it.id) ? { ...it, flagged: true } : it);
    if (!detail) return withFlag(summary);
    if (!summary) return withFlag(detail);
    const summarySignal = summary.ownerSignal ?? summary.owner_signal;
    const liveOwner = {
      ...(!isDetailNewer ? { ownerSignal: summarySignal, owner_signal: summarySignal, openRequestCount: summary.openRequestCount ?? 0 }
        : { ...(summarySignal ? { ownerSignal: summarySignal, owner_signal: summarySignal } : {}), ...(summary.openRequestCount !== undefined ? { openRequestCount: summary.openRequestCount } : {}) }),
      ...definedFields({ notifyAt: summary.notifyAt, latestUnreadSeq: summary.latestUnreadSeq, lastReadSeq: summary.lastReadSeq, lastReadAt: summary.lastReadAt, manualUnread: summary.manualUnread, flagged: summary.flagged, tabSeenAt: summary.tabSeenAt }),
      hasUnseenDelayed: summary.hasUnseenDelayed === true,
    };
    const fullSummaryMerge = isClosedIssue(summary) !== isClosedIssue(detail) || isClosedIssue(summary) || isSummaryNewer;
    const sameMsSummaryUpdate = !fullSummaryMerge && (
      (summary.status ?? summary.state) !== (detail.status ?? detail.state) || summary.priority !== detail.priority ||
      summary.title !== detail.title || summary.deferUntil !== detail.deferUntil
    );
    if (!isDetailNewer && (fullSummaryMerge || sameMsSummaryUpdate)) {
      return withFlag({
        ...detail,
        ...(fullSummaryMerge ? {
          assigneeId: summary.assigneeId, projectId: summary.projectId,
          ...definedFields({ bodyUpdatedAt: summary.bodyUpdatedAt, bodyPreview: summary.bodyPreview }),
          hasArtifacts: summary.hasArtifacts, artifactCount: summary.artifactCount, ...(summary.artifactTabs ? { artifactTabs: summary.artifactTabs } : {}), ...(summary.meta ? { meta: { ...detail.meta, ...summary.meta } } : {}),
        } : {}),
        title: summary.title || detail.title, deferUntil: summary.deferUntil, defer_until: summary.defer_until,
        status: summary.status, state: summary.state, ...(summary.column ? { column: summary.column } : {}), priority: summary.priority, updatedAt: Math.max(summary.updatedAt ?? 0, detail.updatedAt ?? 0), ...liveOwner,
      });
    }
    return withFlag({ ...detail, ...liveOwner });
  }, [detail, summary, isDetailNewer, isSummaryNewer, flaggedIds]);
  const { pending: allPendingUndo } = useUndoActionQueue();
  const hasPendingUndo = useMemo(() => allPendingUndo.some((e) => e.draftKey === statusActionQueueKey(issueId) || e.draftKey === draftKeyForIssue(issueId)), [allPendingUndo, issueId]);

  const preview = summary?.bodyPreview ? summary.bodyPreview.replace(/\s*(?:!?\[\[(?:(?!\]\]).)*|!?\[[^\]]*(?:\]\([^)]*)?)$/su, "").trimEnd() : "";
  const detailBodyStale = Boolean(loading && preview && (!detail?.body || (isSummaryNewer && !detail.body.trim().startsWith(preview.trim().slice(0, 40)))));
  const bodyMarkdown = detailBodyStale ? preview : (detail?.body ?? (loadError ? "" : preview));
  const bodyMinHeight = useMemo(() => {
    const source = bodyMarkdown || preview;
    if (!source) return 81;
    const lines = source.split(/\r\n|\r|\n/).reduce((total, line) => total + Math.max(1, Math.ceil(line.length / 78)), 0);
    return Math.min(960, Math.max(81, lines * 27 + 16));
  }, [bodyMarkdown, preview]);
  // Keep below-body panels out of the first skeleton paint. Otherwise a short
  // loading placeholder places relations at the top, then markdown hydration
  // pushes the same panels hundreds of pixels down in one frame.
  const bodyPanelsReady = !loading || Boolean(detail?.body);
  const railItem = useOwnerRailItem(issueId, store);
  const replyPager = useIssueReplies(issueId, {
    enabled: effectiveShowReplies && Boolean(replyAnchor),
    store, cache, fetchImpl,
  });

  const storeIssueMessages = useThreadMessages(`issue:${issueId}`, store);
  const visibleStoreDiscussion = useMemo(() => storeIssueMessages.filter(isVisibleIssueDiscussionMessage), [storeIssueMessages]);
  const deleted = useSyncSlice(s => s.deletedMessages, Object.is, store, store.subscribeMessages);
  const replies = useMemo(() => {
    const history = detail?.replies?.filter(m => !deleted.has(m.id)) ?? [];
    const base = effectiveShowReplies && replyAnchor && replyPager.replies.length > 0 ? mergeIssueMessages(replyPager.replies, history) : history;
    return effectiveShowReplies ? mergeIssueMessages(base, storeIssueMessages) : history;
  }, [detail?.replies, deleted, effectiveShowReplies, replyAnchor, replyPager.replies, storeIssueMessages]);
  const msgTimes = useMemo(() => findLatestMessageTimestamps(replies, visibleStoreDiscussion.filter((msg) => msg.role !== "user")), [replies, visibleStoreDiscussion]);

  const explicitBodyUpdatedAt = positiveInt(effectiveIssue?.bodyUpdatedAt) ?? positiveInt(effectiveIssue?.meta?.bodyUpdatedAt);

  const liveEvents = useActorLiveEvents(effectiveShowReplies ? relations.liveActorId : undefined, liveLane);
  const parsedTurns = useMemo(() => {
    const scoped = filterParsedTurnsByIssue(parseLiveTurns(liveEvents), issueId);
    return reconcileLiveTurns(scoped, { actorRunning: relations.liveActorRunning && Boolean(scoped.liveTurn), ...msgTimes });
  }, [liveEvents, issueId, relations.liveActorRunning, msgTimes]);
  const runningActorId = relations.liveActorRunning ? relations.liveActorId : undefined, previousRunningId = useRef(runningActorId);
  useEffect(() => {
    if (previousRunningId.current && previousRunningId.current === relations.liveActorId && !runningActorId) liveLane.settleActor(previousRunningId.current, "completed");
    previousRunningId.current = runningActorId;
  }, [liveLane, relations.liveActorId, runningActorId]);
  const isIssueClosed = isClosedIssue(effectiveIssue);
  const result = useMemo(() => {
    const summary = isIssueClosed && detail?.result?.trim();
    if (!summary) return;
    const compact = (text: string) => text.replace(/\s+/g, "");
    const text = compact(summary);
    if (text === compact(bodyMarkdown)) return;
    const latest = mergeIssueMessages(replies, visibleStoreDiscussion).findLast(isAssistantReply);
    if (latest) {
      const answer = compact(latest.text);
      if (answer.includes(text) || (answer && text.includes(answer))) return;
    }
    if (latest || replies.length > 0) {
      // Ignore file references so dates in report names cannot masquerade as commit hashes.
      const withoutRefs = summary.replace(REF_TOKEN_RE, (ref, _, target) => classifyRefKind(target) === "file" ? " " : ref);
      const prose = scanBareDeliverableProse(withoutRefs, () => " ");
      if (/\b(?:[0-9a-f]{7,40}|commit|cherry-pick|squash|git (?:push|merge)|npm (?:run|test)|typecheck|vitest)\b/i.test(prose)) return;
    }
    return summary;
  }, [isIssueClosed, detail?.result, replies, visibleStoreDiscussion, bodyMarkdown]);
  const liveTurn = useMemo(() => {
    if (hasPendingUndo || isIssueClosed || !effectiveShowReplies) return null;
    const chat = selectChatLiveState({ messages: replies, liveTurn: parsedTurns.liveTurn, actorRunning: relations.liveActorRunning });
    return chat.showTail ? chat.liveTurn : null;
  }, [hasPendingUndo, isIssueClosed, effectiveShowReplies, replies, parsedTurns.liveTurn, relations.liveActorRunning]);
  const artifactTabs = useMemo(() => collectIssueArtifactTabs(effectiveIssue), [effectiveIssue]), unsyncedReplyArtifacts = useMemo(() => detail?.unsyncedReplyArtifacts ?? [], [detail?.unsyncedReplyArtifacts]);
  const newArtifactTargets = useMemo(() => new Set(artifactTabs.filter((t) => t.path && isDeliverableTabNew(t, effectiveIssue?.tabSeenAt, unreadCutoverAt)).map((t) => normalizeArtifactPath(t.path!))), [artifactTabs, effectiveIssue?.tabSeenAt, unreadCutoverAt]);
  const replyFileTargets = useMemo(() => collectFileRefTargets(replies.map((r) => r.text)), [replies]);
  const metaSourceTabs = useMemo(() => (unsyncedReplyArtifacts.length > 0 ? [...artifactTabs, ...unsyncedReplyArtifacts] : artifactTabs), [artifactTabs, unsyncedReplyArtifacts]);
  const artifactMetaByTarget = useArtifactMetaByTarget(metaSourceTabs, replyFileTargets, cache);

  const handleSelectDeliverableCard = (tab: WireArtifactTab, allTabs: readonly WireArtifactTab[]) => {
    if (onSelectArtifactTab) onSelectArtifactTab(tab, allTabs); else if (onOpenArtifacts) onOpenArtifacts([tab, ...allTabs.filter((t) => t.id !== tab.id)]);
  };
  const handleRefClick = (refTarget: string) => {
    const action = resolveRefAction(refTarget);
    if (action?.kind === "issue" && onSelectIssue) { onSelectIssue(action.issueId); return; }
    if (action?.kind === "artifact" && (onOpenArtifacts || onSelectArtifactTab)) {
      const canon = action.tab.path ? normalizeArtifactPath(action.tab.path) : "", matched = canon ? artifactTabs.find((t) => isSameArtifactTarget(t.path, canon)) : undefined;
      const metaTitle = canon ? artifactMetaByTarget.get(canon)?.title : undefined, tabToOpen = matched ?? (metaTitle ? { ...action.tab, label: metaTitle, title: metaTitle } : action.tab);
      if (matched) handleSelectDeliverableCard(matched, artifactTabs); else if (onSelectArtifactTab) handleSelectDeliverableCard(tabToOpen, [tabToOpen, ...artifactTabs]); else onOpenArtifacts?.([tabToOpen]);
    }
    onRefClick?.(refTarget);
  };

  const isModal = variant === "modal", bodyScrollRef = useScrollMemory<HTMLDivElement>(isModal ? null : `issue:${issueId}`);
  const modalReplies = useRef<HTMLElement>(null), previousMessages = useRef(storeIssueMessages);
  const [highlightedReplyId, setHighlightedReplyId] = useState<string | null>(null);
  const jumpedAnchorRef = useRef(0), highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current); }, []);
  useEffect(() => {
    if (!effectiveShowReplies || !replyAnchor || jumpedAnchorRef.current === replyAnchor.nonce) return;
    const hit = replies.find((r) => matchesReplyAnchor(r, replyAnchor));
    if (hit) {
      jumpedAnchorRef.current = replyAnchor.nonce; setHighlightedReplyId(hit.id);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => { highlightTimerRef.current = null; setHighlightedReplyId(null); }, 1_300);
      Array.from(modalReplies.current?.querySelectorAll<HTMLElement>("[data-issue-reply]") ?? []).find((row) => row.dataset.issueReply === hit.id)?.scrollIntoView?.({ block: "center", behavior: "smooth" });
      return;
    }
    if (!loading && !replyPager.loading && !replyPager.loadingOlderReplies && !replyPager.olderRepliesError && replyPager.hasMoreReplies) replyPager.loadOlderReplies();
  }, [effectiveShowReplies, replyAnchor, replies, loading, replyPager.loading, replyPager.loadingOlderReplies, replyPager.olderRepliesError, replyPager.hasMoreReplies, replyPager.loadOlderReplies]);
  useEffect(() => {
    const section = modalReplies.current, previous = previousMessages.current;
    previousMessages.current = storeIssueMessages;
    if (isModal && section && storeIssueMessages.some(m => m.role === "user" && m.pending && !previous.some(p => p.id === m.id))) section.scrollIntoView?.({ block: "end", behavior: "smooth" });
  }, [storeIssueMessages, isModal]);
  const stateMeta: IssueClass = effectiveIssue
    ? classify(effectiveIssue, railItem ? railItem.attentionKind === "needs_reply" : undefined)
    : { column: "todo", label: "待办", tone: "neutral", blockers: [] };
  const bodyArtifactTargets = useMemo(() => new Set((bodyMarkdown ? collectEmbeddedFileTargets([bodyMarkdown]) : []).flatMap((t) => { const s = formatArtifactShortPath(t); return s ? [t, s] : [t]; })), [bodyMarkdown]);
  const history = useMemo(() => denoiseIssueHistory(detail?.history ?? []), [detail?.history]);
  const nextTurnStartedAt = parsedTurns.completedTurns.length > 0 ? parsedTurns.liveTurn?.startedAt : undefined;
  const attachedTraces = useMemo(() => (effectiveShowReplies ? attachHistoricalTurnTraces(replies, parsedTurns.completedTurns, { activeIssueId: issueId, nextTurnStartedAt }) : EMPTY_ATTACHED_TRACES), [effectiveShowReplies, replies, parsedTurns.completedTurns, nextTurnStartedAt, issueId]);

  const updatedAt = effectiveIssue?.updatedAt ?? 0, now = useMinuteNow(), stepToIssue = onStepIssue ?? onSelectIssue;
  const paneRef = useRef<HTMLDivElement>(null), neighbors = useMemo(() => resolveIssueNeighbors(issueOrder ?? [], issueId), [issueOrder, issueId]);
  useIssueStepShortcuts(neighbors, stepToIssue, undefined, paneRef, issueOrder);
  const sharedMdProps = { issueId, onRefClick: handleRefClick, activeArtifactTarget, newArtifactTargets, bodyUpdatedAt: explicitBodyUpdatedAt, artifactMetaByTarget, mobileMode };
  const detailLoaded = Boolean(rawDetail && !loading && !loadError);
  const expectedReplySeq = useMemo(() => storeIssueMessages.reduce((max, m) =>
    m.pending || m.role === "user" || m.role === "system" || m.seenAt ? max : Math.max(max, resolveInboxMessageSeq(m)), 0), [storeIssueMessages]);
  const fields = effectiveIssue && { issue: effectiveIssue, store, fetchImpl };
  const isNotFound = loadErrorNotFound && !effectiveIssue;
  const notFoundBackLabel = backLabel === "总览" ? (mobileMode ? "待处理" : "主对话") : backLabel;
  const notFoundBackAction = isModal ? (headerProps.onBack ?? headerProps.onClose) : mobileMode ? (headerProps.onMobileBack ?? headerProps.onClose) : headerProps.onClose;
  const notFoundBackCta = isModal && !headerProps.onBack ? "关闭" : `返回${notFoundBackLabel}`;

  return (
    <div ref={paneRef} data-issue-detail-pane={issueId} data-detail-loaded={detailLoaded ? "true" : "false"} data-expected-reply-seq={expectedReplySeq > 0 ? expectedReplySeq : undefined} className={cx("flex h-full min-h-0 min-w-0 flex-col overflow-hidden", className)}>
      <IssueHeaderBar
        {...headerProps} onMobileSegmentChange={isNotFound ? undefined : headerProps.onMobileSegmentChange} onDeleted={() => { cache.invalidate(issueDetailCacheKey(issueId, false)); cache.invalidate(issueDetailCacheKey(issueId, true)); }} issueId={issueId} isModal={isModal} backLabel={isNotFound ? notFoundBackLabel : backLabel} stateMeta={stateMeta}
        effectiveIssue={effectiveIssue} onSelectIssue={onSelectIssue} mobileMode={mobileMode}
        onSubmitAction={onSubmitAction} onActionCommitted={handleActionCommitted} store={store} fetchImpl={fetchImpl}
      />

      <div ref={bodyScrollRef} className="[overflow-anchor:none] scroll-stable min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto bg-sheet">
        <article className="issue-document w-full min-w-0">
          {isNotFound ?
            <section role="status" data-issue-not-found={issueId} className="my-6 flex flex-col items-center justify-center gap-3 rounded-lg border border-rule bg-well/50 px-6 py-10 text-center">
              <p className="text-body font-semibold text-ink">未找到工单 {issueId}</p>
              <p className="max-w-md text-meta text-muted">该工单不存在或已被删除，链接可能已失效。</p>
              <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                {notFoundBackAction && <button type="button" data-issue-not-found-back="" onClick={notFoundBackAction} className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-edge bg-sheet px-3 text-caption font-medium text-ink transition-colors hover:bg-hover"><span>{notFoundBackCta}</span></button>}
                {!isModal && onOpenKanban && notFoundBackLabel !== "看板" &&
                  <button
                    type="button" data-issue-not-found-board="" onClick={onOpenKanban}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-rule bg-sheet px-3 text-caption font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
                  ><span>打开看板</span></button>}
                <button
                  type="button" data-issue-load-retry="" onClick={handleRetryLoad}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-rule bg-sheet px-3 text-caption font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
                ><RotateCcw className="size-3.5" aria-hidden="true" /><span>重试</span></button>
              </div>
            </section> : (<>
          <header>
            {fields ? <IssueTitle {...fields} /> :
              <h1 data-issue-title="" className="issue-title text-ink">{loading ? "加载中…" : issueId}</h1>}
            <div className="issue-meta flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12.5px] leading-[19px] text-muted">
              {effectiveIssue && <span data-issue-status-badge="" className="inline-flex items-center gap-1" title={stateMeta.title}><IssueStatusIcon state={stateMeta} />{stateMeta.label}</span>}
              {fields && <IssuePriority {...fields} />}
              {fields && !isIssueClosed && isIssueDeferred(fields.issue) && (
                <ParkIssueButton {...fields} disabled={hasPendingUndo}
                  className="inline-flex h-7 items-center gap-1 rounded px-1 text-link hover:bg-hover" />
              )}
              {effectiveIssue && <span data-issue-assignee="" className="truncate">负责人：{relations.assigneeName ?? "未指派"}</span>}
              {relations.delegatedAt && <span data-issue-delegated-at={relations.delegatedAt} title={`当前工单委派时间：${formatShortMonthDayTime(relations.delegatedAt, now)}`} className="num-tabular">委派于 {formatLocalTime(relations.delegatedAt, now)}</span>}
              {updatedAt > 0 && <span className="num-tabular">更新于 {formatRelativeTime(updatedAt, now)}</span>}
              {onOpenCollaboration && <IssueWorkerSummary issueId={issueId} extraChildIds={children} cache={cache} store={store} now={now} onClick={onOpenCollaboration} />}
              {isIssueFlagged(effectiveIssue) &&
                <span data-issue-flagged-badge="" className="inline-flex items-center gap-1 text-warn-ink"><Bookmark className="size-3 fill-current" aria-hidden="true" /><span>已标记</span></span>}
            </div>
          </header>

          {loadError && <div role="alert" data-issue-load-error="" className="flex items-center justify-between gap-2 rounded-lg border border-danger-edge bg-danger-surface px-3 py-2 text-caption text-danger-ink">
            <span className="min-w-0 flex-1">{loadError}</span>
            <button type="button" data-issue-load-retry="" onClick={handleRetryLoad} className="inline-flex shrink-0 items-center gap-1 rounded-sm border border-danger-edge bg-sheet px-2 py-0.5 text-[11.5px] font-medium text-danger-ink transition-colors hover:opacity-85"><RotateCcw className="size-3" aria-hidden="true" /><span>重试</span></button>
          </div>}
          {result && <IssueText issueId={issueId} result>
            <h2 className="mb-1.5 text-caption font-semibold text-muted">结果说明</h2>
            <IssueMarkdown store={store} source={result} {...sharedMdProps} />
          </IssueText>}
          {unsyncedReplyArtifacts.length > 0 && <div data-issue-unsynced-artifacts="" className="flex w-full flex-wrap items-center gap-1.5 pt-0.5">
            <span className="text-[11px] text-muted">讨论中另有 {unsyncedReplyArtifacts.length} 份更新附件：</span>
            {unsyncedReplyArtifacts.map((art) =>
              <button
                key={art.id} type="button" data-unsynced-artifact={art.path} onClick={() => art.path && handleRefClick(art.path)}
                title={art.path ? formatArtifactShortPath(art.path) : art.label}
                className="inline-flex max-w-[16rem] cursor-pointer items-center gap-1 rounded-sm border border-rule bg-sheet/80 px-1.5 py-0.5 text-[11px] font-medium text-ink transition-colors hover:bg-sheet"
              ><Paperclip className="size-3 shrink-0 text-muted" aria-hidden="true" /><span className="truncate">{art.path ? formatArtifactShortPath(art.label || art.path) : art.label}</span></button>)}
          </div>}
          <IssueText issueId={issueId} minHeight={loading ? bodyMinHeight : undefined}>
            {detailBodyStale && <div role="status" data-issue-body-syncing="" className="mb-2 text-caption text-muted">正在同步最新正文…</div>}
            {loading && !bodyMarkdown ?
              <div className="space-y-2 py-2" aria-label="正在加载工单详情…">
                <div className="h-3 w-11/12 animate-pulse rounded-pill bg-skeleton" /><div className="h-3 w-4/5 animate-pulse rounded-pill bg-skeleton" />
                <div className="h-3 w-2/3 animate-pulse rounded-pill bg-skeleton" /><span className="sr-only">正在加载工单详情…</span>
              </div>
            : bodyMarkdown ?
              <IssueMarkdown store={store} source={bodyMarkdown} {...sharedMdProps} /> : !loadError && <div className="py-4 text-meta text-muted">暂无正文内容</div>}
          </IssueText>
          {bodyPanelsReady && <>
            {Boolean(rawDetail) && <Suspense fallback={null}><IssueCodeDiffPanel issueId={issueId} actorsMap={actorsMap} fetchImpl={fetchImpl} deferMs={80} updatedAt={effectiveIssue?.updatedAt} workerStatus={relations.liveActorId ? actorsMap.get(relations.liveActorId)?.status : undefined} /></Suspense>}
            {effectiveShowReplies &&
              <IssueRepliesSection key={issueId}
                ref={modalReplies} renderReplyActions={renderReplyActions} replies={replies} attachedTraces={attachedTraces} liveActorId={relations.liveActorId} liveTurn={liveTurn}
                highlightedReplyId={highlightedReplyIdProp ?? highlightedReplyId} store={store} compactArtifactTargets={bodyArtifactTargets.size > 0 ? bodyArtifactTargets : undefined}
                {...sharedMdProps} />}
            {detail?.progress &&
              <details data-issue-progress="" className="text-caption text-muted">
                <summary className="cursor-pointer">
                  历史进度{detail.progress.at ? ` · ${formatShortMonthDayTime(detail.progress.at, now)}` : ""}{detail.progress.by && ` · ${displayActorName(detail.progress.by, detail.progress.by)}`}
                  {detail.progress.percent !== undefined && ` · ${detail.progress.percent}%`}
                </summary><p className="mt-2 text-ink-2">{detail.progress.summary}</p>
              </details>}
            <IssueHistorySection history={history} actorsMap={actorsMap} />
            <IssueRelationsPanel liveLane={liveLane} dependsOn={dependsOn} blocks={blocks} childrenIds={children} onSelectIssue={onSelectIssue} store={store} />
          </>}
          </>)}
        </article>
      </div>
    </div>
  );
}

function IssueText({ issueId, result, minHeight, children }: {
  issueId: string; result?: boolean; minHeight?: number; children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  const { selectedText, syncSelection, clearSelection } = useElementSelection(ref, true, issueId);
  const quotePosition = useSelectionQuotePosition(Boolean(selectedText));
  const quoteSelection = () => {
    if (!selectedText) return;
    const scopeKey = draftKeyForIssue(issueId);
    injectComposerQuote({
      scopeKey, sourceScopeKey: scopeKey, sourceMessageId: result ? `issue-result:${issueId}` : `issue-body:${issueId}`,
      authorLabel: result ? "结果说明" : "工单正文", excerpt: makeQuoteExcerpt(selectedText),
    });
    clearSelection();
  };
  const quoteButton = selectedText && quotePosition && <button type="button" data-quote-selection="" onMouseDown={e => e.preventDefault()} onClick={quoteSelection}
    className="fixed z-50 h-8 rounded-md border border-rule bg-sheet px-2 text-caption font-medium text-ink shadow-soft" style={quotePosition}>
    引用追问
  </button>;
  return <section ref={ref} onMouseUp={syncSelection} onKeyUp={syncSelection}
    aria-label={result ? "执行结果" : "工单正文"} data-issue-result={result ? "" : undefined}
    data-issue-body={result ? undefined : ""}
    className={result ? "py-3" : "issue-body"} style={!result && minHeight ? { minHeight } : undefined}>
    {quoteButton && createPortal(quoteButton, ref.current?.closest("dialog") ?? document.body)}
    {children}
  </section>;
}
export const IssueDetailPane = (props: IssueDetailPaneProps) => <IssueDetailContent key={props.issueId} {...props} />;

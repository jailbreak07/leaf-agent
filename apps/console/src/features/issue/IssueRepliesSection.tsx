import { turnStepsLoader } from "@/data/turn-steps.ts";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { MessageSquare } from "lucide-react";
import { splitMessageSegments } from "@/core/markdown/message-segments.ts";
import type { WireMessage } from "@/core/protocol/types.ts";
import { displayActorName } from "@/core/state/actor-label.ts";
import { matchesMessageId, resolveInboxMessageSeq } from "@/core/state/issue-classify.ts";
import { formatLocalTime } from "@/core/state/relative-time.ts";
import { extractMessageTurnId, resolveTurnRowKey, type TurnTrace, type attachHistoricalTurnTraces } from "@/core/state/turn-trace.ts";
import { isAssistantReply, useIssueCardMeta } from "@/data/issue-replies.ts";
import { isIssueClosedKind } from "@/data/sync-store-normalizers.ts";
import { syncStore, type SyncStore } from "@/data/sync-store.ts";
import { useElementSelection } from "@/ui/feedback/draft-undo-hooks.ts";
import { useTraceExpansion } from "@/ui/feedback/use-trace-expansion.ts";
import { ReceiptBadge } from "@/ui/feedback/ReceiptBadge.tsx";
import { IssueEmbedCard } from "@/ui/markdown/FootnoteRef.tsx";
import { MarkdownView, TurnTraceBlock, useLocalToday } from "@/ui/index.ts";

const ReplyIssueCard = ({ issueId, alias, store, onRefClick }: { issueId: string; alias?: string; store: SyncStore; onRefClick?: (refTarget: string) => void }) =>
  <IssueEmbedCard {...useIssueCardMeta(issueId, alias, store)} onRefClick={onRefClick} />;
export function IssueMarkdown({ source, store, ...mdProps }: { source: string; store: SyncStore } & Pick<IssueRepliesSectionProps, "issueId" | "activeArtifactTarget" | "newArtifactTargets" | "compactArtifactTargets" | "bodyUpdatedAt" | "artifactMetaByTarget" | "mobileMode" | "onRefClick">) {
  const segments = useMemo(() => splitMessageSegments(source), [source]);
  return <>{segments.map((seg, idx) => seg.kind === "issue_embed" ? <ReplyIssueCard key={`issue-${seg.issueId}-${idx}`} issueId={seg.issueId} alias={seg.alias} store={store} onRefClick={mdProps.onRefClick} /> : <MarkdownView key={`md-${idx}`} source={seg.text} {...mdProps} />)}</>;
}

const claimUniqueKey = (used: Set<string>, preferred: string, fallback: string): string => { const key = used.has(preferred) ? fallback : preferred; used.add(key); return key; };

export interface IssueRepliesSectionProps {
  ref?: Ref<HTMLElement>; issueId?: string;
  renderReplyActions?: (reply: WireMessage, author: string, selection?: { text: string; clear: () => void }) => ReactNode;
  replies: readonly WireMessage[]; attachedTraces: ReturnType<typeof attachHistoricalTurnTraces>;
  liveActorId: string | undefined; liveTurn: TurnTrace | null; activeArtifactTarget: string | null;
  newArtifactTargets?: ReadonlySet<string>; compactArtifactTargets?: ReadonlySet<string>; bodyUpdatedAt?: number;
  artifactMetaByTarget?: ReadonlyMap<string, { kind: string; updatedAt?: number; fileMtime?: number; title?: string }>;
  mobileMode?: boolean; onRefClick: (refTarget: string) => void; highlightedReplyId?: string | null; store?: SyncStore;
}

function traceProps(expansion: ReturnType<typeof useTraceExpansion>, key: string) {
  return {
    rowKey: key, open: expansion.openTraces.has(key), onToggle: () => expansion.toggleTrace(key),
    openGroups: expansion.openTraceGroups.get(key), onToggleGroup: (id: string) => expansion.toggleTraceGroup(key, id),
    openSteps: expansion.openTraceSteps.get(key), onToggleStep: (id: string) => expansion.toggleTraceStep(key, id),
  };
}

function IssueReplyItem({ expansion, today, timeLabel, reply, replyKey, replySeq, highlighted, hasReplyText, replyTrace, liveActorId, renderReplyActions, store, mdProps }: {
  expansion: ReturnType<typeof useTraceExpansion>; today: number; timeLabel: string; reply: WireMessage; replyKey: string; replySeq: number; highlighted: boolean; hasReplyText: boolean; replyTrace?: TurnTrace;
  liveActorId: string | undefined; renderReplyActions: IssueRepliesSectionProps["renderReplyActions"]; store: SyncStore; mdProps: Omit<Parameters<typeof IssueMarkdown>[0], "source" | "store">;
}) {
  const bodyRef = useRef<HTMLDivElement>(null), { selectedText, syncSelection, clearSelection } = useElementSelection(bodyRef, Boolean(renderReplyActions && hasReplyText), reply.id);
  const name = reply.role === "user" ? "你" : displayActorName(reply.senderName ?? reply.senderId, reply.senderId) || "代理";
  return <li data-row-key={replyKey} data-issue-reply={reply.id} data-reply-seq={replySeq > 0 ? replySeq : undefined} data-quote-highlighted={highlighted ? "true" : undefined} data-message-pending={reply.pending || undefined} className={`group flex gap-2.5${highlighted ? " quote-target-flash rounded-sm" : ""}`}>
    <div className="min-w-0 flex-1 space-y-1">
      <div className="flex flex-wrap items-center gap-2 text-caption">
        <span className="font-semibold text-ink">{name}</span>
        {timeLabel && <time className="text-[11px] text-faint num-tabular">{timeLabel}</time>}
        {reply.pending ? <span className="text-muted">发送中…</span> : <ReceiptBadge receipt={reply.receipt} today={today} variant={reply.role === "user" ? "inline" : "pill"} />}
        {renderReplyActions?.(reply, name, selectedText ? { text: selectedText, clear: clearSelection } : undefined)}
      </div>
      <div ref={bodyRef} onMouseUp={syncSelection} onKeyUp={syncSelection} className="space-y-1">
        {replyTrace && (replyTrace.steps.length > 0 || replyTrace.stepSummary) && <TurnTraceBlock {...traceProps(expansion, replyKey)} trace={replyTrace} actorId={liveActorId} hasAnswer={hasReplyText} loadSteps={turnStepsLoader(replyTrace, store.dbEpoch)} />}
        {hasReplyText && <IssueMarkdown source={reply.text} store={store} {...mdProps} />}
      </div>
    </div>
  </li>;
}

export function IssueRepliesSection({
  ref, renderReplyActions, replies, attachedTraces, liveActorId, liveTurn, highlightedReplyId = null, store = syncStore,
  ...mdProps
}: IssueRepliesSectionProps) {
  const expansion = useTraceExpansion(), today = useLocalToday();
  const [showAllReplies, setShowAllReplies] = useState(false);
  const list = useRef<HTMLOListElement>(null);
  const hiddenReplyCount = showAllReplies ? 0 : Math.max(0, replies.length - 30);
  // The parent tries to scroll to a quoted reply before it is mounted.
  const revealQuote = !!highlightedReplyId && hiddenReplyCount > 0 &&
    replies.some((reply, index) => index < hiddenReplyCount && matchesMessageId(reply, highlightedReplyId));
  useLayoutEffect(() => {
    if (!revealQuote) return;
    setShowAllReplies(true);
    list.current?.querySelector<HTMLElement>('[data-quote-highlighted="true"]')?.scrollIntoView?.({ block: "center" });
  }, [revealQuote]);
  const hasTrailingTraces = attachedTraces.standaloneTraces.length > 0 || liveTurn;
  if (replies.length === 0 && !hasTrailingTraces) return null;
  const visibleReplies = hiddenReplyCount && !revealQuote ? replies.slice(hiddenReplyCount) : replies;

  const hasAssistantReply = replies.some(isAssistantReply);
  const usedReplyKeys = new Set<string>(), usedTraceKeys = new Set<string>();

  return (
    <>
      {replies.length > 0 && (
        <section ref={ref} aria-label="评论与回复" data-issue-replies="" className="scroll-mb-4 border-t border-rule pt-4">
          <h2 className="mb-3 inline-flex items-center gap-1.5 text-caption font-semibold text-ink-2">
            <MessageSquare className="size-3.5 text-muted" aria-hidden="true" /><span>评论与回复 ({replies.length})</span>
          </h2>
          {hiddenReplyCount > 0 && !revealQuote && <button type="button" data-issue-replies-load-earlier="" onClick={() => setShowAllReplies(true)} className="mb-3 text-caption text-link hover:text-ink">查看更早 {hiddenReplyCount} 条回复</button>}
          <ol ref={list} className="space-y-4">
            {visibleReplies.map((reply) => {
              const replyTrace = attachedTraces.byMessageId.get(reply.id);
              const replyTurnId = reply.role !== "user" ? (extractMessageTurnId(reply) ?? replyTrace?.turnId) : undefined;
              const replyKey = claimUniqueKey(usedReplyKeys, resolveTurnRowKey(replyTurnId, reply.id), reply.id);
              const replySeq = resolveInboxMessageSeq(reply), highlighted = matchesMessageId(reply, highlightedReplyId);
              const hasReplyText = Boolean(reply.text.trim()), timeLabel = formatLocalTime(reply.createdAt, today);
              if (isIssueClosedKind(reply.kind)) {
                const closeStatusRaw = typeof reply.meta?.status === "string" ? reply.meta.status.trim().toLowerCase() : "";
                const closeStatusLabel = closeStatusRaw === "cancelled" || closeStatusRaw === "not_planned" ? "已取消" : "已完成";
                return (
                  <li
                    key={replyKey} data-row-key={replyKey} data-issue-reply={reply.id} data-reply-seq={replySeq > 0 ? replySeq : undefined}
                    data-quote-highlighted={highlighted ? "true" : undefined} data-issue-close-event="" data-issue-close-status={closeStatusRaw || "closed"} role="separator"
                    aria-label={closeStatusLabel} className={`flex flex-col items-center gap-1 py-1 text-center${highlighted ? " quote-target-flash rounded-sm" : ""}`}>
                    <div className="flex w-full items-center gap-3">
                      <span className="h-px flex-1 bg-rule" aria-hidden="true" />
                      <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-faint">
                        <span>{closeStatusLabel}</span>
                        {timeLabel && <><span aria-hidden="true">·</span><time className="num-tabular">{timeLabel}</time></>}
                      </span>
                      <span className="h-px flex-1 bg-rule" aria-hidden="true" />
                    </div>
                    {!hasAssistantReply && hasReplyText && <div data-issue-close-summary="" className="max-w-[85%] text-[11.5px] leading-relaxed text-muted"><IssueMarkdown source={reply.text} store={store} {...mdProps} /></div>}
                  </li>
                );
              }
              return <IssueReplyItem key={replyKey} today={today} timeLabel={timeLabel} expansion={expansion} reply={reply} replyKey={replyKey} replySeq={replySeq} highlighted={highlighted} hasReplyText={hasReplyText} replyTrace={replyTrace} liveActorId={liveActorId} renderReplyActions={renderReplyActions} store={store} mdProps={mdProps} />;
            })}
          </ol>
        </section>
      )}
      {hasTrailingTraces &&
        <section aria-label="思考与工具记录" data-issue-turn-traces="" className={replies.length > 0 ? "space-y-2" : "space-y-2 border-t border-rule pt-4"}>
          {attachedTraces.standaloneTraces.map((trace, idx) => {
            const traceKey = claimUniqueKey(usedTraceKeys, resolveTurnRowKey(trace.turnId, trace.id), usedTraceKeys.has(trace.id) ? `${trace.id}:${idx}` : trace.id);
            return <TurnTraceBlock key={traceKey} {...traceProps(expansion, traceKey)} trace={trace} actorId={liveActorId} loadSteps={turnStepsLoader(trace, store.dbEpoch)} />;
          })}
          {liveTurn && <article data-live-stream-tail="" className="space-y-1.5">
            <TurnTraceBlock {...traceProps(expansion, resolveTurnRowKey(liveTurn.turnId, liveTurn.id))} live trace={liveTurn} actorId={liveActorId} fallbackTs={liveActorId ? store.getActorsMap?.().get(liveActorId)?.activeTurnStartedAt ?? 0 : 0} />
          </article>}
        </section>}
    </>
  );
}

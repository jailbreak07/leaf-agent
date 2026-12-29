import { cx, rovingTabKey } from "@/core/state/utils.ts";
import type { HTMLAttributes } from "react";

export type BadgeTone = "neutral" | "ok" | "warn" | "danger" | "live" | "info" | "inverse";
interface BadgeProps extends HTMLAttributes<HTMLSpanElement> { tone?: BadgeTone; pulse?: boolean; }

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: "bg-well text-ink-2 border-card-edge",
  ok: "bg-ok-surface text-ok-ink border-ok-edge",
  warn: "bg-warn-surface text-warn-ink border-warn-edge",
  danger: "bg-danger-surface text-danger-ink border-danger-edge",
  live: "bg-live-surface text-live-ink border-live-edge",
  info: "bg-info-surface text-info-ink border-info-edge",
  inverse: "bg-inverse text-inverse-ink border-transparent",
};

export function Badge({ tone = "neutral", pulse = false, className, children, ...rest }: BadgeProps) {
  return <span
    className={cx(
      "inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border px-1.5 text-caption font-medium leading-none num-tabular whitespace-nowrap",
      TONE_CLASSES[tone], className,
    )} {...rest}>
    {pulse && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-pill bg-current animate-breathe" />}
    {children}
  </span>;
}

export function MobileIssueTabs({
  active, pendingReplyCount = 0, hasUnread = false, onChange,
}: { active: "detail" | "chat"; pendingReplyCount?: number; hasUnread?: boolean; onChange: (segment: "detail" | "chat") => void }) {
  return <div role="tablist" aria-label="工单视图" data-mobile-issue-tabs="" onKeyDown={(e) => rovingTabKey(e, active === "detail" ? 0 : 1, 2, (i) => onChange(i === 0 ? "detail" : "chat"))} className="inline-grid h-9 shrink-0 grid-cols-2 gap-0.5 justify-self-center rounded-md bg-bg p-0.5">
    <button
      type="button" role="tab" tabIndex={active === "detail" ? 0 : -1} aria-selected={active === "detail"} data-mobile-issue-tab="detail" onClick={() => onChange("detail")}
      className={`inline-flex min-h-[32px] items-center justify-center rounded-sm px-3 text-[13px] font-medium whitespace-nowrap transition-colors ${active === "detail" ? "bg-selected text-ink" : "text-muted"}`}
    >详情</button>
    <button
      type="button" role="tab" tabIndex={active === "chat" ? 0 : -1} aria-selected={active === "chat"} data-mobile-issue-tab="chat"
      data-mobile-chat-pending={pendingReplyCount > 0 ? String(pendingReplyCount) : undefined} aria-label={pendingReplyCount > 0 ? `对话（${pendingReplyCount} 项待拍板）` : undefined}
      onClick={() => onChange("chat")}
      className={`relative inline-flex min-h-[32px] items-center justify-center gap-1.5 rounded-sm px-3 text-[13px] font-medium whitespace-nowrap transition-colors ${active === "chat" ? "bg-selected text-ink" : pendingReplyCount > 0 ? "text-warn-ink" : "text-muted"}`}
    >
      <span>对话</span>
      {pendingReplyCount > 0 ?
        <span
          data-mobile-chat-pending-badge="" aria-hidden="true"
          className="inline-flex h-4 min-w-4 items-center justify-center rounded-pill border border-warn-edge bg-warn-surface px-1 text-[10.5px] font-semibold leading-none text-warn-ink num-tabular"
        >{pendingReplyCount}</span>
      : hasUnread && active !== "chat" ? <span data-mobile-chat-unread-dot="" aria-hidden="true" className="pointer-events-none absolute top-1.5 right-1.5 size-1.5 rounded-pill bg-accent" />
      : null}
    </button>
  </div>;
}

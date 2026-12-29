import { Clock } from "lucide-react";
import type { WireActor } from "@/core/protocol/types.ts";
import { displayActorName } from "@/core/state/actor-label.ts";
import type { denoiseIssueHistory } from "@/core/state/issue-history.ts";
import { formatShortMonthDayTime } from "@/core/state/relative-time.ts";
import { useLocalToday } from "@/ui/view-memory.ts";

interface IssueHistorySectionProps { history: ReturnType<typeof denoiseIssueHistory>; actorsMap: ReadonlyMap<string, WireActor>; }

export function IssueHistorySection({ history, actorsMap }: IssueHistorySectionProps) {
  const today = useLocalToday();
  if (history.length === 0) return null;

  const resolveHistoryActor = (actorId: string | null | undefined): string => {
    if (!actorId) return "";
    if (actorId === "user" || actorId === "owner") return "你";
    if (actorId === "system" || actorId === "hook") return "系统";
    const actor = actorsMap.get(actorId), label = displayActorName(actor?.name ?? actorId, actorId);
    return /^agent\d+$/i.test(label) ? "Leaf Agent" : label;
  };

  return <section aria-label="变更记录" data-issue-history="" className="border-t border-rule pt-4 text-caption">
    <h2 className="mb-2 inline-flex items-center gap-1.5 text-caption font-semibold text-ink-2">
      <Clock className="size-3.5 text-muted" aria-hidden="true" />
      <span>变更记录 ({history.length})</span>
    </h2>
    <ul className="space-y-1.5 border-l border-rule pl-3 text-muted">
      {history.map((ev) => {
        const who = resolveHistoryActor(ev.actorId), timeLabel = formatShortMonthDayTime(ev.ts, today);
        return <li key={ev.id} data-issue-history-item={ev.kind} data-issue-history-count={ev.count > 1 ? ev.count : undefined}
          className="relative flex items-center justify-between gap-2">
          <span className="absolute top-1.5 -left-[15.5px] size-1.5 rounded-pill bg-edge" aria-hidden="true" />
          <span className="min-w-0 truncate">{who ? `${who} · ` : ""}{ev.summary}</span>
          {ev.count > 1 && <span data-issue-history-repeat="" title={`连续 ${ev.count} 次相同变更`}
            className="shrink-0 rounded-pill bg-well px-1.5 py-0.5 font-mono text-[10.5px] text-faint num-tabular">×{ev.count}</span>}
          {timeLabel && <time className="ml-auto shrink-0 font-mono text-[11px] text-faint num-tabular">{timeLabel}</time>}
        </li>;
      })}
    </ul>
  </section>;
}

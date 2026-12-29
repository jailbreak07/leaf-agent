import { StatusRing } from "./IssueStatusIcon.tsx";
import { normalizePriority } from "@/core/state/issue-classify.ts";

export const PRIORITY_TITLES = ["P0 · 紧急", "P1 · 高优", "P2 · 常规", "P3 · 低优"] as const;
interface PriorityIconProps { priority: number | null | undefined; showLabel?: boolean; compact?: boolean; }

/** Linear-style priority glyph: P0 is an alert, P1..P3 are signal bars. */
export function PriorityIcon({ priority, showLabel = false, compact = false }: PriorityIconProps) {
  const p = normalizePriority(priority), title = PRIORITY_TITLES[p];
  return <span data-priority={`P${p}`} title={title}
    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-caption font-medium num-tabular">
    {p === 0 ? <StatusRing glyph="urgent" className="size-3.5 shrink-0 text-danger" /> : <svg viewBox="0 0 16 16" className="size-3.5 shrink-0" aria-hidden="true">
      {[0, 1, 2].map((i) => <rect key={i} x={1.75 + i * 4.75} y={9 - i * 3.5} width="3" height={5 + i * 3.5} rx="1"
		className={3 - i >= p ? (p === 1 ? "fill-high" : "fill-ink-2") : "fill-muted"}
        opacity={3 - i >= p ? 1 : 0.24} />)}
    </svg>}
    <span className={showLabel ? "text-muted" : "sr-only"}>{compact ? title.split(" · ")[1] : title}</span>
  </span>;
}

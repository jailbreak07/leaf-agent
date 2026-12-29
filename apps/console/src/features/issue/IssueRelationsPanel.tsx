import { useState } from "react";
import { ChevronDown, ChevronRight, GitBranch, Link2 } from "lucide-react";
import type { LiveLaneStore } from "@/data/live-lane.ts";
import { useIssueStatus } from "@/data/issue-feeds.ts";
import { syncStore, type SyncStore } from "@/data/sync-store.ts";

function RelationRow({
  label, ids, attr, icon, onSelect, store, classify,
}: { label: string; ids: readonly string[]; attr: "dep" | "block" | "child"; icon: "link" | "branch"; onSelect?: (id: string) => void; store: SyncStore; classify: ReturnType<typeof useIssueStatus>; }) {
  if (ids.length === 0) return null;
  const Icon = icon === "branch" ? GitBranch : Link2;
  return <div className="flex flex-wrap items-center gap-1.5">
    <Icon className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />
    <span className="text-muted">{label}：</span>
    {ids.map((id) => {
      const issue = store.getIssueById(id), state = issue && classify(issue);
      const status = state?.label, tooltip = [id, status, issue?.title].filter(Boolean).join(" · ");
      return <button key={id} type="button" data-relation-kind={attr} data-relation-id={id} title={tooltip} onClick={() => onSelect?.(id)}
        className="inline-flex max-w-full items-center gap-1.5 rounded-sm px-1.5 py-1 text-caption leading-4 text-ink-2 transition-colors hover:bg-hover hover:text-ink">
        <span className="shrink-0 font-mono font-medium num-tabular">{id}</span>
        {issue?.title && <span className="max-w-[200px] truncate">{issue.title}</span>}
        {status && <span title={state?.title} className="shrink-0 text-[10.5px] text-faint">{status}</span>}
      </button>;
    })}
  </div>;
}

interface IssueRelationsPanelProps {
  dependsOn: readonly string[]; blocks: readonly string[]; childrenIds: readonly string[];
  onSelectIssue?: (issueId: string) => void; store?: SyncStore; liveLane?: LiveLaneStore;
}

export function IssueRelationsPanel({ dependsOn, blocks, childrenIds, onSelectIssue, store = syncStore, liveLane }: IssueRelationsPanelProps) {
  const classify = useIssueStatus(store, liveLane);
  const [relationsToggled, setRelationsToggled] = useState<boolean | null>(null);
  const [relationsExpanded, setRelationsExpanded] = useState(false);
  const totalRelations = dependsOn.length + blocks.length + childrenIds.length;
  if (totalRelations === 0) return null;

  const relationsOpen = relationsToggled ?? totalRelations <= 6;
  // Share one window across the three categories, in display order.
  let remaining = relationsExpanded ? totalRelations : 24;
  function take(ids: readonly string[]) {
    const shown = ids.length <= remaining ? ids : ids.slice(0, remaining);
    remaining -= shown.length;
    return shown;
  }
  const deps = take(dependsOn), blocked = take(blocks), children = take(childrenIds);
  const hidden = totalRelations - deps.length - blocked.length - children.length;
  const parts: string[] = [];
  if (dependsOn.length > 0) parts.push(`前置 ${dependsOn.length}`);
  if (blocks.length > 0) parts.push(`阻塞 ${blocks.length}`);
  if (childrenIds.length > 0) parts.push(`子工单 ${childrenIds.length}`);

  return <section aria-label="依赖与子单" data-issue-relations="" className="border-t border-rule pt-4 text-caption">
    <details open={relationsOpen} className="group/rel">
      <summary data-issue-relations-toggle="" onClick={(e) => { e.preventDefault(); setRelationsToggled(!relationsOpen); }}
        className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-sm py-1 font-semibold text-ink-2 select-none hover:text-ink">
        <span className="inline-flex items-center gap-1.5">
          {relationsOpen ? <ChevronDown className="size-3.5 text-muted" aria-hidden="true" /> : <ChevronRight className="size-3.5 text-muted" aria-hidden="true" />}
          <span>依赖与子单</span>
        </span>
        <span className="font-normal text-muted num-tabular">{parts.join(" · ")}</span>
      </summary>
      <div className="space-y-2 pt-2 pl-5">
        <RelationRow classify={classify} label="前置依赖" ids={deps} attr="dep" icon="link" onSelect={onSelectIssue} store={store} />
        <RelationRow classify={classify} label="阻塞工单" ids={blocked} attr="block" icon="link" onSelect={onSelectIssue} store={store} />
        <RelationRow classify={classify} label="子工单" ids={children} attr="child" icon="branch" onSelect={onSelectIssue} store={store} />
        {hidden > 0 && <button type="button" data-issue-relations-expand="" onClick={() => setRelationsExpanded(true)} className="text-caption text-link hover:text-ink">展开其余 {hidden} 项</button>}
      </div>
    </details>
  </section>;
}

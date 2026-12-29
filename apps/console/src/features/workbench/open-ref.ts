import type { WireArtifactTab } from "@/core/protocol/types.ts";
import { inferFileArtifactKind, resolveRefAction } from "@/core/state/issue-artifacts.ts";

export { inferFileArtifactKind, resolveRefAction };

interface OpenRefHandlers {
  selectIssue: (issueId: string) => void;
  openArtifacts: (tabs: readonly WireArtifactTab[]) => void;
}

export function openRefTarget(refTarget: string, handlers: OpenRefHandlers): boolean {
  const t = refTarget.trim(), m = /^(?:note:([a-z0-9._-]+)|((?:note|mem)[-_][a-z0-9._-]+))$/i.exec(t), rid = m?.[1] || m?.[2];
  const action = rid ? null : resolveRefAction(t);
  if (action?.kind === "issue") {
    handlers.selectIssue(action.issueId);
    return true;
  }
  const tab = action?.tab ?? (rid ? { id: `record:${rid}`, kind: "record" as const, label: `笔记 ${rid}`, recordId: rid } : null);
  if (!tab) return false;
  handlers.openArtifacts([tab]);
  return true;
}

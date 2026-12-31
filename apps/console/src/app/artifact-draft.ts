import { artifactDraftTools } from "@leaf/platform/artifact-bridge";
import type { WireArtifactTab } from "@/core/protocol/types.ts";
import type { DraftRequest, DraftResult } from "@/core/security/frame-bridge.ts";
import { injectComposerDraft, toggleComposerDraftItem } from "@/core/state/draft-injection.ts";
import { readDraftState, readStorage, subscribeDraft } from "@/core/state/drafts.ts";
import { captureArtifactOpener, dedupeArtifactTabs, isSameArtifactTarget, mergeSyncedArtifactTab, nextArtifactRefreshNonce, normalizeArtifactPath, restoreArtifactOpenerFocus, type ArtifactOpenerSnapshot } from "@/core/state/issue-artifacts.ts";
import { onReadingMemoryReset, readView, savePane } from "@/core/state/reading-memory.ts";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/** Ref target of the deliverable currently open in a preview pane (drives the weak 「◉ 已在中栏查看」 card state). */
export function artifactTargetOf(tab: WireArtifactTab | null | undefined): string | null {
  return tab ? (tab.path ?? tab.recordId ?? tab.url ?? null) : null;
}

const watchedGroupDrafts = new Set<string>();
if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("storage", (e) => {
  if (e.key === null) artifactDraftTools.clearEditedGroups();
  else if (watchedGroupDrafts.has(e.key) && readStorage(e.key) === e.newValue) artifactDraftTools.clearEditedGroups(e.key);
});

export function injectArtifactDraft(req: DraftRequest, draftKey: string): DraftResult {
  // Blocks belong to the stable artifact (`sourceId`), so a reload / remount keeps owning (and can replace) them.
  // Keep direct callers aligned with FrameHost's stable identity. HTML frames
  // may report either a route URL or a deliverable path, so normalize before
  // persisting choices and looking up edited groups.
  const source = artifactDraftTools.normalizeArtifactSourceId(req.sourceId || req.frameId);
  if (!watchedGroupDrafts.has(draftKey)) {
    watchedGroupDrafts.add(draftKey);
    subscribeDraft(draftKey, (value) => { if (!value.trim()) artifactDraftTools.clearEditedGroups(draftKey); });
  }
  const itemId = req.quote ? req.text : req.mode === "toggle" ? req.itemId : undefined;
  if (itemId) {
    const group = !req.quote && req.group ? req.group : "";
    const before = group ? readDraftState(draftKey) : null;
    const hadEditedGroup = Boolean(
      group && before && before.text.trim() &&
      !before.choices.some((c) => c.sourceId === source && c.group === group) &&
      artifactDraftTools.consumeEditedGroup(draftKey, source, group, before.text),
    );
    const toggled = toggleComposerDraftItem(draftKey, itemId, req.text, source, req.group, {
      mountId: req.quote || req.synced ? undefined : req.frameId, quote: req.quote,
    });
    if (group && !toggled.selected) artifactDraftTools.clearEditedGroups(draftKey, source, group);
    const status = toggled.status === "appended" && hadEditedGroup ? "appended_after_user_edit" : toggled.status;
    if (status === "appended_after_user_edit") showToast({ message: "你已修改过上次插入的内容，新内容已追加到草稿末尾", tone: "neutral" });
    return { ok: true, status, selected: toggled.selected };
  }
  const result = injectComposerDraft(draftKey, req.text, req.mode, source);
  if (result.status === "appended_after_user_edit") showToast({ message: "你已修改过上次插入的内容，新内容已追加到草稿末尾", tone: "neutral" });
  return { ok: true, status: result.status };
}

/** Shared tab-list state for secondary artifact preview panes (Chat tab split + Kanban modal split). */
export function useArtifactTabList(sourceTabs?: readonly WireArtifactTab[], session: string | null = null, split = true) {
  const [tabs, setTabs] = useState<readonly WireArtifactTab[]>([]), [activeId, setActiveId] = useState<string | null>(null), [dominant, setDominant] = useState(false);
  // Restore before committing children so the outgoing actor's tabs never mount in the new session.
  const [tabSession, setTabSession] = useState<string | null>(null);
  if (tabSession !== session) {
    const pane = session && split ? readView(session)?.pane : undefined;
    setTabSession(session);
    setTabs(pane?.tabs ?? []); setActiveId(pane?.active ?? null); setDominant(pane?.mode === "dominant");
  }
  useLayoutEffect(() => session ? onReadingMemoryReset(() => setTabSession(null)) : undefined, [session]);
  useLayoutEffect(() => {
    if (session && split && (activeId || readView(session)?.pane)) {
      savePane(session, { active: activeId, mode: !activeId ? "three_pane" : dominant ? "dominant" : "four_pane" }, tabs);
    }
  }, [session, split, tabs, activeId, dominant]);
  const tabsRef = useRef<readonly WireArtifactTab[]>(tabs), activeIdRef = useRef<string | null>(activeId), dominantRef = useRef(dominant), sourceTabsRef = useRef(sourceTabs), openedNonceRef = useRef(new Map<string, number>());
  const openerRef = useRef<ArtifactOpenerSnapshot>({ el: null, target: null });
  tabsRef.current = tabs; activeIdRef.current = activeId; dominantRef.current = dominant; sourceTabsRef.current = sourceTabs;

  useEffect(() => {
    if (!sourceTabs?.length || tabsRef.current.length === 0) return;
    setTabs((prev) => {
      let changed = false;
      const next = prev.map((cur) => {
        const hit = sourceTabs.find((s) => s.id === cur.id || (cur.path && s.path && isSameArtifactTarget(cur.path, s.path)));
        const merged = hit ? mergeSyncedArtifactTab(cur, hit, cur.id) : null;
        if (!merged) return cur;
        changed = true; return merged;
      });
      if (!changed) return prev;
      tabsRef.current = next; return next;
    });
  }, [sourceTabs, session]);

  const openTabs = useCallback((rawIncoming: readonly WireArtifactTab[]) => {
    const incoming = dedupeArtifactTabs([rawIncoming]);
    if (incoming.length === 0) return;
    openerRef.current = captureArtifactOpener(openerRef.current, incoming[0]);
    const next = [...tabsRef.current], indexById = new Map(next.map((t, idx) => [t.id, idx])), indexByPath = new Map<string, number>();
    next.forEach((t, i) => { if (t.path) indexByPath.set(normalizeArtifactPath(t.path), i); });
    let firstResolvedId = incoming[0]!.id;
    incoming.forEach((tab, incomingIdx) => {
      const normPath = tab.path ? normalizeArtifactPath(tab.path) : undefined;
      const known = normPath ? sourceTabsRef.current?.find((s) => isSameArtifactTarget(s.path, normPath)) : undefined;
      const pathIdx = normPath ? (indexByPath.get(normPath) ?? next.findIndex((t) => isSameArtifactTarget(t.path, normPath))) : -1;
      const idx = indexById.get(tab.id) ?? (pathIdx >= 0 ? pathIdx : undefined);
      const existing = idx !== undefined ? next[idx]! : undefined, resolvedPath = known?.path ?? normPath, targetId = existing?.id ?? known?.id ?? tab.id;
      const updatedAt = Math.max(tab.updatedAt ?? 0, known?.updatedAt ?? 0, existing?.updatedAt ?? 0) || undefined;
      const refreshNonce = incomingIdx === 0 ? nextArtifactRefreshNonce(openedNonceRef.current, resolvedPath ?? targetId, resolvedPath, idx !== undefined, existing?.refreshNonce) : existing?.refreshNonce;
      const finalTab: WireArtifactTab = { ...tab, ...known, id: targetId, ...(resolvedPath ? { path: resolvedPath } : {}), ...(updatedAt ? { updatedAt } : {}), ...(refreshNonce ? { refreshNonce } : {}) };
      if (idx !== undefined) next[idx] = finalTab;
      else { indexById.set(finalTab.id, next.length); if (resolvedPath) indexByPath.set(normalizeArtifactPath(resolvedPath), next.length); next.push(finalTab); }
      if (incomingIdx === 0) firstResolvedId = finalTab.id;
    });
    tabsRef.current = next; activeIdRef.current = firstResolvedId; setTabs(next); setActiveId(firstResolvedId);
  }, []);

  const closeAll = useCallback(() => {
    if (tabsRef.current.length === 0 && activeIdRef.current === null && !dominantRef.current) return;
    tabsRef.current = []; activeIdRef.current = null; dominantRef.current = false; setTabs([]); setActiveId(null); setDominant(false);
  }, []);

  const toggleTab = useCallback((tab: WireArtifactTab, allTabs: readonly WireArtifactTab[]) => {
    const normPath = tab.path ? normalizeArtifactPath(tab.path) : undefined;
    const matched = tabsRef.current.find((t) => t.id === tab.id || isSameArtifactTarget(t.path, normPath));
    if (matched && activeIdRef.current === matched.id) return closeAll();
    openTabs([tab, ...allTabs.filter((t) => t.id !== tab.id)]);
  }, [openTabs, closeAll]);

  const closeTab = useCallback((tabId: string) => {
    const remaining = tabsRef.current.filter((t) => t.id !== tabId), nextActive = activeIdRef.current === tabId ? (remaining[0]?.id ?? null) : activeIdRef.current;
    tabsRef.current = remaining; activeIdRef.current = nextActive; setTabs(remaining); setActiveId(nextActive);
    if (remaining.length === 0) { dominantRef.current = false; setDominant(false); }
  }, []);

  const selectTab = useCallback((id: string | null) => { activeIdRef.current = id; setActiveId(id); }, []);
  const clearOpener = useCallback(() => { openerRef.current = { el: null, target: null }; }, []);
  const restoreFocus = useCallback((scopes: readonly (HTMLElement | null | undefined)[], paneEl?: HTMLElement | null) => {
    const snap = openerRef.current;
    openerRef.current = { el: null, target: null };
    restoreArtifactOpenerFocus(snap, scopes, paneEl);
  }, []);
  return { tabs, activeId, setActiveId: selectTab, dominant, setDominant, openTabs, toggleTab, closeTab, closeAll, clearOpener, restoreFocus };
}

import { readView, saveView } from "@/core/state/reading-memory.ts";
import { cx } from "@/core/state/utils.ts";
import { useLatest } from "../use-latest.ts";
import { defaultRangeExtractor, observeElementOffset, useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown } from "lucide-react";
import { createContext, memo, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type ReactNode, type Ref } from "react";
import { viewMemory } from "../view-memory.ts";

export const VirtualRowContext = createContext(false);

// Repositioning measured rows should not rebuild every card in the window.
function RowContent<T>({ item, index, render }: { item: T; index: number; render: (item: T, index: number) => ReactNode }) {
  return render(item, index);
}
const VirtualRowContent = memo(RowContent) as typeof RowContent;

interface VirtualListProps<T> {
  items: readonly T[]; getKey: (item: T, index: number) => string; renderItem: (item: T, index: number) => ReactNode;
  estimateSize?: number; overscan?: number; stickToBottom?: boolean; preservePrependAnchor?: boolean; scrollKey?: string;
  className?: string; scrollClassName?: string; contentClassName?: string; topSlot?: ReactNode;
  onReachTop?: () => void; onReachBottom?: () => void; role?: string; ariaLabel?: string; initialViewportHeight?: number; empty?: ReactNode;
  jumpToBottomRef?: Ref<() => void>; getReplyId?: (item: T) => string | undefined;
  skipResume?: boolean; activeIndex?: number; pinnedIndex?: number; initialScrollIndex?: number | null; jumpTarget?: { index: number; seq: number } | null;
  onScrollElement?: (el: HTMLDivElement | null) => void; persistScroll?: boolean | "anchor"; loadingHistory?: boolean;
  rowHeights?: Map<string, number>;
  onRowsChanged?: () => void; onHistoryViewingChange?: (viewing: boolean) => void;
}

const BOTTOM_THRESHOLD_PX = 48, TOP_REACH_THRESHOLD_PX = 80, USER_INTERACT_WINDOW_MS = 1200, POINTER_FOCUS_WINDOW_MS = 400;
const JUMP_HIDE_PX = 36;
const hasLayout = (el: HTMLElement) => el.scrollHeight > 0 && el.clientHeight > 0;
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

function observeResizeRaf(targets: readonly Element[], onResize: () => void): (() => void) | undefined {
  if (typeof ResizeObserver === "undefined") return undefined;
  let frame: number | null = null;
  const ro = new ResizeObserver(() => {
    frame ??= requestAnimationFrame(() => { frame = null; onResize(); });
  });
  for (const el of targets) ro.observe(el);
  return () => { if (frame !== null) cancelAnimationFrame(frame); ro.disconnect(); };
}

export function VirtualList<T>({
  items, getKey, renderItem, estimateSize = 72, overscan = 6, stickToBottom = false,
  scrollKey, className = "", scrollClassName = "", contentClassName = "", topSlot,
  onReachTop, onReachBottom, preservePrependAnchor = stickToBottom || !!onReachTop, role, ariaLabel, initialViewportHeight = 600,
  empty, activeIndex, pinnedIndex = -1, jumpToBottomRef, getReplyId,
  skipResume = false, initialScrollIndex = null, jumpTarget = null, onScrollElement, persistScroll = false, rowHeights, loadingHistory, onHistoryViewingChange, onRowsChanged,
}: VirtualListProps<T>) {
  "use no memo";
  const scrollRef = useRef<HTMLDivElement>(null), contentRef = useRef<HTMLDivElement>(null);
  const positionsRef = useRef(persistScroll === true ? viewMemory.scroll : new Map<string, number>());
  const stuckRef = useRef(stickToBottom), initialBottomDoneRef = useRef(false);
  const programmaticScrollRef = useRef(false), lastUserInteractAtRef = useRef(0), pointerDownRef = useRef(false);
  const lastPointerAtRef = useRef(0), focusPausedRef = useRef(false);
  const lastScrollTopRef = useRef(0), lastScrollHeightRef = useRef(0);
  const lastScrollKeyRef = useRef<string | undefined>(scrollKey);
  const topLoadArmedRef = useRef(true);
  const itemsLengthRef = useLatest(items.length), scrollKeyRef = useLatest(scrollKey);
  const prevSnapshotRef = useRef({ activeKey: "", keys: [] as readonly string[], items: [] as readonly T[], contentTop: 0, hasTopSlot: false });
  const [jump, setJump] = useState<"scroll" | "reply" | null>(null);
  const [positionedKey, setPositionedKey] = useState<string | null>(null);
  const syncOffsetRef = useRef<((offset: number) => void) | null>(null), pendingSavedOffsetRef = useRef<number | null>(null);
  const anchoredKeyRef = useRef<string | null>(null), lastJumpSeqRef = useRef(0);
  const activeKey = scrollKey ?? "__default__";
  const setHistoryViewing = (viewing: boolean) => onHistoryViewingChange?.(viewing);
  // MessageList keys this component by thread. Read once so new writes cannot override a first visit's unread jump.
  const session = persistScroll === "anchor" && stickToBottom ? scrollKey : undefined;
  const [resume] = useState(() => session && !skipResume ? readView(session)?.chat : undefined);
  const anchor = useRef(resume === "bottom" ? undefined : resume);
  const hasInitialAnchor = !resume && initialScrollIndex !== null && initialScrollIndex >= 0 && initialScrollIndex < items.length;

  useEffect(() => { onScrollElement?.(scrollRef.current); return () => onScrollElement?.(null); }, [onScrollElement]);
  useLayoutEffect(() => {
    setHistoryViewing(!stuckRef.current);
    return () => setHistoryViewing(false);
  }, [onHistoryViewingChange]);

  const syncScroll = (el: HTMLElement, offset: number, top?: number) => {
    syncOffsetRef.current?.(offset);
    lastScrollTopRef.current = top ?? el.scrollTop;
    lastScrollHeightRef.current = el.scrollHeight;
  };
  const savePosition = (el: HTMLElement) => {
    const key = scrollKeyRef.current;
    if (key && itemsLengthRef.current) positionsRef.current.set(key, el.scrollTop);
  };

  // TanStack invalidates its measurements when getItemKey changes. A stream
  // can replace row contents without changing any of the indexed keys.
  const prev = prevSnapshotRef.current, prior = prev.keys;
  const keys = useMemo(() => {
    if (items.length === prior.length && items.every((item, i) => getKey(item, i) === prior[i])) return prior;
    return items.map(getKey);
  }, [items, getKey]);
  const reading = !stuckRef.current && prev.activeKey === activeKey && prior.length > 0;
  const headChanged = reading && preservePrependAnchor && keys.length > 0 && keys[0] !== prior[0];
  const getItemKey = useMemo(() => (index: number) => keys[index] ?? String(index), [keys]);
  const virtualizer = useVirtualizer({
    // Resolve the old visible key before rendering so refs never measure the wrong page at the old offset.
    anchorTo: headChanged && !anchor.current ? "end" : "start",
    count: items.length, getScrollElement: () => scrollRef.current,
    estimateSize: index => rowHeights?.get(getItemKey(index)) ?? estimateSize,
    measureElement: (el, entry) => {
      // Restore the measured prefix along with scrollTop. Replacing it with
      // estimates would shift cards as the overscan rows are measured again.
      const key = el.getAttribute("data-row-key")!, cached = rowHeights?.get(key);
      if (!entry && cached && typeof ResizeObserver !== "undefined") return cached;
      const height = entry?.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height;
      if (height) rowHeights?.set(key, height);
      return height || cached || estimateSize;
    },
    getItemKey,
    overscan,
    // Keep the keyboard target mounted even when wheel scrolling takes it outside the overscan.
    rangeExtractor: pinnedIndex < 0 || pinnedIndex >= items.length ? defaultRangeExtractor : range => {
      const indices = defaultRangeExtractor(range);
      if (!indices.includes(pinnedIndex)) indices.splice(pinnedIndex < range.startIndex ? 0 : indices.length, 0, pinnedIndex);
      return indices;
    },
    initialRect: { width: 320, height: initialViewportHeight },
    initialOffset: () => {
      if (anchor.current) return anchor.current.top;
      if (hasInitialAnchor && initialScrollIndex !== null) return initialScrollIndex * estimateSize;
      const saved = scrollKey ? positionsRef.current.get(scrollKey) : undefined;
      return saved ?? (stickToBottom && items.length > 0 ? Math.max(0, items.length * estimateSize - initialViewportHeight) : 0);
    },
    observeElementOffset: (instance, cb) => {
      syncOffsetRef.current = (offset: number) => cb(offset, false);
      const cleanup = observeElementOffset(instance, cb);
      return () => { syncOffsetRef.current = null; cleanup?.(); };
    },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement;
      if (!el) return;
      const emit = () => {
        const r = el.getBoundingClientRect();
        cb(r.height || r.width ? r : { width: 320, height: initialViewportHeight });
        if (r.height > 0 && hasLayout(el)) {
          if (pendingSavedOffsetRef.current !== null) {
            const target = pendingSavedOffsetRef.current; pendingSavedOffsetRef.current = null;
            programmaticScrollRef.current = true; el.scrollTop = target; syncScroll(el, el.scrollTop);
          } else if (stuckRef.current && !anchor.current && itemsLengthRef.current > 0) scrollToBottomImmediate();
        }
      };
      emit();
      return observeResizeRaf([el], emit);
    },
  });

  const distanceFromBottom = (el: HTMLElement, top = el.scrollTop) => hasLayout(el)
    ? el.scrollHeight - top - el.clientHeight : virtualizer.getTotalSize() - top - initialViewportHeight;
  // Even a small upward scroll pauses following. Keep the button stable between the two thresholds.
  const syncJump = (el: HTMLElement, distance = distanceFromBottom(el)) => {
    if (stuckRef.current || distance <= JUMP_HIDE_PX) setJump(null);
    else if (distance > Math.min(140, Math.max(48, (el.clientHeight || initialViewportHeight) / 4))) setJump(prev => prev ?? "scroll");
  };

  // A disclosure at the bottom of a long row can move when the text above it expands.
  // Anchor the control only if it actually moved. Streaming below it should not pull the reader along.
  const disclosure = useRef<{ row: HTMLElement; control: HTMLElement; offset: number } | null>(null);
  const rememberDisclosure = (target: EventTarget) => {
    if (!preservePrependAnchor || !(target instanceof Element)) return;
    const control = target.closest<HTMLElement>("button, summary, [aria-expanded]");
    const row = control?.closest<HTMLElement>("[data-row-key]");
    if (!row || !control || row.parentElement !== contentRef.current) return;
    if (control.matches("summary, [aria-expanded], [data-trace-toggle], [data-notice-toggle]")) {
      markUserInteraction();
      if (stickToBottom) { stuckRef.current = false; setHistoryViewing(true); }
    }
    const start = virtualizer.measurementsCache[Number(row.dataset.index)]?.start;
    if (stuckRef.current || start === undefined) return;
    disclosure.current = { row, control, offset: control.getBoundingClientRect().top - row.getBoundingClientRect().top };
  };
  useLayoutEffect(() => {
    // Pixel-based lists already restore the measured prefix. Don't let the
    // virtualizer add the estimate delta to a newly selected offset.
    if (rowHeights && persistScroll === true && !preservePrependAnchor) {
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;
      return;
    }
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = preservePrependAnchor ? (row, delta, list) => {
      if (stuckRef.current || anchor.current) return false;
      const top = (list.scrollOffset ?? 0) - prevSnapshotRef.current.contentTop;
      // Also compensate rows fully above the reader during upward scrolling.
      if (row.end <= top) return true;
      const saved = disclosure.current;
      if (!saved || saved.row.dataset.rowKey !== row.key) return false;
      disclosure.current = null;
      if (!saved.control.isConnected) return false;
      const offset = saved.control.getBoundingClientRect().top - saved.row.getBoundingClientRect().top;
      return Math.abs(offset - saved.offset - delta) < 1;
    } : undefined;
  }, [virtualizer, preservePrependAnchor, persistScroll, rowHeights]);

  const markUserInteraction = () => {
    disclosure.current = null;
    if (session) { anchor.current = undefined; virtualizer.cancelScroll(); }
    pendingSavedOffsetRef.current = null; lastUserInteractAtRef.current = Date.now();
    programmaticScrollRef.current = false;
  };

  const hasRecentUserInteraction = () => pointerDownRef.current || (lastUserInteractAtRef.current > 0 && Date.now() - lastUserInteractAtRef.current <= USER_INTERACT_WINDOW_MS);
  const hasKeyboardFocus = () => {
    const el = scrollRef.current, active = document.activeElement;
    return focusPausedRef.current && !!el && active instanceof Node && el.contains(active) && active !== el ? true : (focusPausedRef.current = false);
  };

  const scrollToBottomImmediate = (mode?: "initial" | "explicit") => {
    const el = scrollRef.current;
    if (!el) return;
    pendingSavedOffsetRef.current = null; programmaticScrollRef.current = true;
    const count = itemsLengthRef.current;
    if (mode === "initial" && count > 0) { try { virtualizer.scrollToIndex(count - 1, { align: "end" }); } catch { /* fallback below */ } }
    const maxScroll = Math.max(el.scrollHeight, virtualizer.getTotalSize());
    const viewportH = el.clientHeight || initialViewportHeight;
    const targetOffset = Math.max(0, maxScroll - viewportH), isLaidOut = hasLayout(el);
    if (mode === "explicit" && el.scrollTo) el.scrollTo({ top: maxScroll, behavior: "instant" });
    else el.scrollTop = maxScroll;
    syncScroll(el, isLaidOut ? Math.max(0, Math.min(el.scrollTop, targetOffset)) : targetOffset);
    if (isLaidOut) savePosition(el);
  };

  useEffect(() => {
    const release = () => { if (!pointerDownRef.current) return; pointerDownRef.current = false; lastPointerAtRef.current = lastUserInteractAtRef.current = Date.now(); };
    const clearPointerFocus = (e: KeyboardEvent) => { if (e.key === "Tab" || SCROLL_KEYS.has(e.key)) lastPointerAtRef.current = 0; };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("keydown", clearPointerFocus, true);
    return () => { window.removeEventListener("pointerup", release); window.removeEventListener("pointercancel", release); window.removeEventListener("keydown", clearPointerFocus, true); };
  }, []);

  // Restore scroll position for a given scrollKey without putting scrollTop in reactive state
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    anchoredKeyRef.current = null; pendingSavedOffsetRef.current = null;
    programmaticScrollRef.current = focusPausedRef.current = false;
    const saved = !session && scrollKey && itemsLengthRef.current && !hasInitialAnchor ? positionsRef.current.get(scrollKey) : undefined;
    stuckRef.current = stickToBottom && !hasInitialAnchor && !anchor.current;
    initialBottomDoneRef.current = hasInitialAnchor;
    setJump(null);
    if (saved !== undefined || !stickToBottom) {
      const top = saved ?? 0, visible = hasLayout(el);
      programmaticScrollRef.current = saved !== undefined || el.scrollTop !== 0;
      if (!visible && saved !== undefined) pendingSavedOffsetRef.current = top;
      el.scrollTop = top; syncScroll(el, top, visible ? el.scrollTop : top);
      const remaining = distanceFromBottom(el, top);
      stuckRef.current = stickToBottom && remaining <= BOTTOM_THRESHOLD_PX;
      if (stickToBottom) syncJump(el, remaining);
      initialBottomDoneRef.current = true; setPositionedKey(activeKey);
    }
    setHistoryViewing(!stuckRef.current);
  }, [scrollKey, stickToBottom, activeKey]);

  useEffect(() => {
    if (activeIndex === undefined || activeIndex < 0 || activeIndex >= items.length) return;
    programmaticScrollRef.current = true;
    virtualizer.scrollToIndex(activeIndex, { align: "auto" });
    // Intentionally keyed on the active row only, not on every list mutation.
  }, [activeIndex]);

  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (items.length === 0) {
      initialBottomDoneRef.current = false;
      setPositionedKey(null);
      if (stickToBottom) { stuckRef.current = !anchor.current; setJump(null); }
    }
    // A completed turn may reuse its live row key. Track actual replies, excluding history before the old first row.
    if (reading && getReplyId && items !== prev.items) {
      const previousFirstIndex = headChanged && items.length > prior.length ? keys.indexOf(prior[0]!) : -1;
      const index = items.findLastIndex(item => !!getReplyId(item));
      if (index >= Math.max(0, previousFirstIndex)) {
        const id = getReplyId(items[index]!);
        if (prev.items.findLastIndex(item => getReplyId(item) === id) < 0) setJump("reply");
      }
    }
    const stablePrefix = reading && !headChanged && !anchor.current && prev.hasTopSlot === (topSlot != null)
      && (keys === prior || (keys.length >= prior.length && prior.every((key, i) => keys[i] === key)));
    const contentTop = !session ? 0 : stablePrefix ? prev.contentTop : contentRef.current?.offsetTop ?? 0;
    if (headChanged && !anchor.current && el) {
      programmaticScrollRef.current = true;
      if (contentTop !== prev.contentTop) el.scrollTop += contentTop - prev.contentTop;
      syncScroll(el, el.scrollTop);
      savePosition(el);
    }
    prevSnapshotRef.current = { activeKey, keys, items, contentTop, hasTopSlot: topSlot != null };
  }, [keys, items, getReplyId, totalSize, scrollKey, activeKey, stickToBottom, session, topSlot != null]);

  const scrollToIndexAnchored = (index: number, align: "start" | "center") => {
    const el = scrollRef.current;
    if (!el) return;
    const isExplicitJump = align === "center";
    pendingSavedOffsetRef.current = null;
    stuckRef.current = false;
    initialBottomDoneRef.current = true;
    programmaticScrollRef.current = true;
    if (isExplicitJump) lastUserInteractAtRef.current = Date.now();
    const prevTop = el.scrollTop;
    try { virtualizer.scrollToIndex(index, { align }); } catch { /* fallback below */ }
    const isLaidOut = hasLayout(el);
    const viewportH = el.clientHeight || initialViewportHeight;
    const inset = isExplicitJump ? Math.max(0, (viewportH - estimateSize) / 2) : 0;
    const rawOffset = Math.max(0, index * estimateSize - inset);
    const targetOffset = isLaidOut ? Math.max(0, virtualizer.getOffsetForIndex(index, align)?.[0] ?? rawOffset) : rawOffset;
    if (!isLaidOut || (el.scrollTop === prevTop && Math.abs(el.scrollTop - targetOffset) > 1)) el.scrollTop = targetOffset;
    syncScroll(el, isLaidOut ? el.scrollTop : rawOffset);
    savePosition(el);
    setPositionedKey(activeKey);
    const canScroll = isLaidOut && el.scrollHeight > el.clientHeight + BOTTOM_THRESHOLD_PX;
    const remaining = distanceFromBottom(el, rawOffset);
    const isNearBottom = isLaidOut ? remaining <= BOTTOM_THRESHOLD_PX : index >= items.length - 1;
    stuckRef.current = stickToBottom && (isExplicitJump ? (!canScroll || (isNearBottom && index >= items.length - 1)) : isNearBottom);
    setHistoryViewing(!stuckRef.current);
    if (stickToBottom) syncJump(el, remaining);
  };

  // First-unread scroll anchor: stop at the top of the first unread message instead of jumping to bottom
  useLayoutEffect(() => {
    if (!scrollRef.current || !hasInitialAnchor || initialScrollIndex === null || anchoredKeyRef.current === activeKey) return;
    anchoredKeyRef.current = activeKey;
    scrollToIndexAnchored(initialScrollIndex, "start");
  }, [hasInitialAnchor, initialScrollIndex, activeKey, estimateSize, items.length, stickToBottom]);

  // Explicit jump target (e.g. quote jump): detach from stickToBottom and scroll virtualizer to target row
  useLayoutEffect(() => {
    if (!scrollRef.current || !jumpTarget || jumpTarget.seq === lastJumpSeqRef.current || jumpTarget.index < 0 || jumpTarget.index >= items.length) return;
    anchor.current = undefined; lastJumpSeqRef.current = jumpTarget.seq;
    scrollToIndexAnchored(jumpTarget.index, "center");
  }, [jumpTarget, items.length, estimateSize, initialViewportHeight, scrollKey, activeKey, stickToBottom]);

  // Reapply the same row + intra-row offset before paint as estimates become measurements.
  // A temporarily clamped scrollTop is not evidence that the reader wants to follow the tail.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottom || !items.length || (!stuckRef.current && !anchor.current && positionedKey === activeKey)) return;
    const saved = anchor.current;
    const savedIndex = saved ? keys.indexOf(saved.id) : -1;
    if (saved && savedIndex < 0 && loadingHistory) return;
    if (saved && savedIndex >= 0) {
      const row = virtualizer.measurementsCache[savedIndex];
      const top = row ? row.start + Math.min(saved.offset, row.size - 1) + (contentRef.current?.offsetTop ?? 0) : saved.top;
      stuckRef.current = false; programmaticScrollRef.current = true;
      pendingSavedOffsetRef.current = el.clientHeight ? null : top;
      if (Math.abs(el.scrollTop - top) > 0.5) el.scrollTop = top;
      syncScroll(el, el.clientHeight ? el.scrollTop : top);
      syncJump(el, distanceFromBottom(el, top));
    } else if (saved || stuckRef.current) {
      if (saved) { anchor.current = undefined; stuckRef.current = true; setHistoryViewing(false); }
      scrollToBottomImmediate(initialBottomDoneRef.current ? undefined : "initial");
      if (session && !loadingHistory && (!resume || saved) && el.clientHeight) saveView(session, { chat: "bottom" });
      setJump(null);
    }
    initialBottomDoneRef.current = true; setPositionedKey(activeKey);
  }, [items, totalSize, stickToBottom, activeKey, hasInitialAnchor, loadingHistory, positionedKey, topSlot != null]);

  useEffect(() => {
    if (!stickToBottom) return;
    const contentEl = contentRef.current, scrollEl = scrollRef.current;
    if (!contentEl || !scrollEl) return;
    return observeResizeRaf([contentEl, scrollEl], () => {
      if (!itemsLengthRef.current) return;
      if (stuckRef.current) scrollToBottomImmediate();
      else if (scrollEl.clientHeight) syncJump(scrollEl);
    });
  }, [stickToBottom, items.length > 0]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el || (el.scrollHeight === 0 && el.clientHeight === 0) || anchor.current) return;
    const prevTop = lastScrollTopRef.current, prevHeight = lastScrollHeightRef.current;
    const nextTop = el.scrollTop, nextHeight = el.scrollHeight;
    const changedScrollKey = lastScrollKeyRef.current !== scrollKey;
    lastScrollKeyRef.current = scrollKey;
    lastScrollTopRef.current = nextTop; lastScrollHeightRef.current = nextHeight;

    const userActive = hasRecentUserInteraction(), wasProgrammatic = programmaticScrollRef.current;
    savePosition(el);

    programmaticScrollRef.current = false;
    if (stickToBottom) {
      const focusPaused = hasKeyboardFocus(), distance = nextHeight - nextTop - el.clientHeight;
      const isNearBottom = distance <= BOTTOM_THRESHOLD_PX;
      // A real upward offset is an explicit reader action even when it comes
      // from a scrollbar track, momentum tail, assistive technology, or code
      // that adjusts scrollTop without a wheel/pointer event. Detach from the
      // tail before processing the stream's height changes so the next frame
      // cannot pull the reader back down.
      const movedUp = !changedScrollKey && !wasProgrammatic && nextTop < prevTop - 2 && distance > 0;
      const heightGrewWithoutUpwardScroll = nextHeight > prevHeight && nextTop >= prevTop;
      if (movedUp) stuckRef.current = false;
      if (stuckRef.current && !focusPaused && !isNearBottom && (!userActive || wasProgrammatic || heightGrewWithoutUpwardScroll)) {
        scrollToBottomImmediate();
        return;
      }
      if (movedUp || (userActive && !wasProgrammatic && !isNearBottom)) anchoredKeyRef.current = activeKey;
      if (onReachBottom && nextTop > prevTop && !wasProgrammatic && distance <= el.clientHeight) onReachBottom();
      stuckRef.current = !onReachBottom && !focusPaused && !movedUp && (stuckRef.current ? isNearBottom : nextTop > prevTop && !wasProgrammatic && distance <= 24);
      setHistoryViewing(!stuckRef.current);
      if (stuckRef.current) topLoadArmedRef.current = true;
      syncJump(el, distance);
    }

    if (session && items.length && (!loadingHistory || userActive)) {
      const local = nextTop - (contentRef.current?.offsetTop ?? 0), row = virtualizer.getVirtualItemForOffset(local);
      if (row) saveView(session, { chat: stuckRef.current ? "bottom" : { id: String(row.key), offset: local - row.start, top: nextTop } });
    }
    if (nextTop > TOP_REACH_THRESHOLD_PX * 2) topLoadArmedRef.current = true;
    if (onReachTop && (!stickToBottom || initialBottomDoneRef.current) && !stuckRef.current && !wasProgrammatic && userActive && topLoadArmedRef.current && nextTop <= TOP_REACH_THRESHOLD_PX && nextTop < prevTop && nextHeight > el.clientHeight) {
      topLoadArmedRef.current = false;
      setHistoryViewing(true);
      onReachTop();
    }
  };

  const handleFocus = (e: FocusEvent<HTMLDivElement>) => {
    const el = scrollRef.current, target = e.target;
    if (!el || !(target instanceof HTMLElement) || target === el || !el.contains(target)) return;
    if (pointerDownRef.current || (lastPointerAtRef.current > 0 && Date.now() - lastPointerAtRef.current < POINTER_FOCUS_WINDOW_MS)) return;
    markUserInteraction();
    if (stickToBottom) { focusPausedRef.current = true; stuckRef.current = false; }
    const view = el.getBoundingClientRect(), rect = target.getBoundingClientRect(), prevTop = el.scrollTop;
    if (view.height > 0 && rect.height > 0) {
      const pad = Math.min(8, Math.max(0, (view.height - rect.height) / 2));
      if (rect.top < view.top) el.scrollTop = Math.max(0, prevTop + rect.top - view.top - pad);
      else if (rect.bottom > view.bottom) el.scrollTop = prevTop + Math.min(rect.bottom - view.bottom + pad, Math.max(0, rect.top - view.top));
      if (el.scrollTop !== prevTop) { syncScroll(el, el.scrollTop, prevTop); savePosition(el); }
    }
    if (stickToBottom && hasLayout(el)) {
      const distance = distanceFromBottom(el);
      if (distance > BOTTOM_THRESHOLD_PX) anchoredKeyRef.current = activeKey;
      syncJump(el, distance);
    }
  };
  const handleBlur = (e: FocusEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el || !focusPausedRef.current || (e.relatedTarget instanceof Node && el.contains(e.relatedTarget) && e.relatedTarget !== el)) return;
    focusPausedRef.current = false;
    if (stickToBottom && hasLayout(el) && distanceFromBottom(el) <= BOTTOM_THRESHOLD_PX) {
      stuckRef.current = true; setHistoryViewing(false); setJump(null);
      if (session) saveView(session, { chat: "bottom" });
    }
  };

  const jumpToBottom = () => {
    anchoredKeyRef.current = activeKey;
    if (!items.length && !anchor.current) return;
    lastUserInteractAtRef.current = 0; pointerDownRef.current = focusPausedRef.current = false; anchor.current = undefined;
    virtualizer.cancelScroll();
    if (session) saveView(session, { chat: "bottom" });
    stuckRef.current = true; setJump(null);
    topLoadArmedRef.current = true;
    setHistoryViewing(false);
    scrollToBottomImmediate("explicit");
  };
  useImperativeHandle(jumpToBottomRef, () => jumpToBottom);

  const deferInitialBottom = stickToBottom && items.length > 0 && positionedKey !== activeKey;
  const virtualItems = deferInitialBottom ? [] : virtualizer.getVirtualItems();

  useEffect(() => { onRowsChanged?.(); }, [virtualItems, onRowsChanged]);

  return (
    <div className={cx("relative flex min-h-0 min-w-0 flex-1 flex-col", className)}>
      <div
        ref={scrollRef} style={session ? { position: "relative", overflowAnchor: "none" } : rowHeights ? { overflowAnchor: "none" } : undefined}
        onClickCapture={e => rememberDisclosure(e.target)}
        onScroll={handleScroll} onWheel={e => {
          focusPausedRef.current = false; markUserInteraction();
          if (e.deltaY > 0 && distanceFromBottom(e.currentTarget) <= 1) onReachBottom?.();
        }}
        onTouchStart={() => { focusPausedRef.current = false; lastPointerAtRef.current = Date.now(); markUserInteraction(); }}
        onPointerDown={() => { focusPausedRef.current = false; pointerDownRef.current = true; lastPointerAtRef.current = Date.now(); markUserInteraction(); }}
        onKeyDown={(e) => { if (SCROLL_KEYS.has(e.key) || e.key === "Tab") markUserInteraction(); }} onFocus={handleFocus} onBlur={handleBlur}
        role={role} aria-label={ariaLabel}
        className={cx("min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto scroll-stable", scrollClassName)}
      >
        {items.length === 0 && empty ? <div className="flex min-h-full flex-col">
          {topSlot && <div className={cx("w-full min-w-0 shrink-0", contentClassName)}>{topSlot}</div>}
          <div className="flex min-h-0 flex-1 items-center justify-center">{empty}</div>
        </div> : <>
          {topSlot && <div className={cx("w-full min-w-0", contentClassName)}>{topSlot}</div>}
          {items.length > 0 && <div ref={contentRef} className={cx("relative w-full min-w-0", contentClassName)} style={{ height: `${totalSize}px` }}>
            <VirtualRowContext.Provider value>{virtualItems.map((virtualRow) => {
              const item = items[virtualRow.index];
              if (item === undefined) return null;
              return <div key={virtualRow.key} data-index={virtualRow.index} data-row-key={String(virtualRow.key)} ref={virtualizer.measureElement} style={{ position: "absolute", top: virtualRow.start, left: 0, width: "100%" }}>
                <VirtualRowContent item={item} index={virtualRow.index} render={renderItem} />
              </div>;
            })}</VirtualRowContext.Provider>
          </div>}
        </>}
      </div>

      {stickToBottom && jump && <div data-jump-latest-bar="" data-touch-compact="" className="flex w-full shrink-0 justify-center px-3 py-1.5">
        {/* Let the click dismiss outside hints. Dismissing on press can move the button before release. */}
        <button type="button" onMouseDown={e => e.stopPropagation()} onClick={jumpToBottom} aria-live="polite" data-jump-latest=""
          aria-label={jump === "scroll" ? "回到底部" : undefined} title={jump === "scroll" ? "回到底部" : "回到最新"}
          className={cx("inline-flex items-center border shadow-xs transition-colors", jump === "reply"
            ? "h-8 gap-1.5 rounded-pill border-sig bg-sig px-3 text-[12px] font-medium text-sig-ink hover:bg-sig-hover"
            : "size-8 justify-center rounded-full border-edge bg-sheet/95 text-ink-2 hover:border-edge hover:bg-well hover:text-ink")}>
          <ArrowDown className={jump === "reply" ? "size-3.5" : "size-4"} aria-hidden="true" />
          {jump === "reply" ? <span>有新回复</span> : <span className="sr-only">回到底部</span>}
        </button>
      </div>}
    </div>
  );
}

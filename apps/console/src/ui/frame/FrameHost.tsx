import { watchArtifactMatch } from "@/core/state/artifact-search.ts";
import { artifactDraftTools, forwardPageState } from "@leaf/platform/artifact-bridge";
import { classifyRefKind } from "@/core/markdown/ref-core.ts";
import { readSelectedDraftItems } from "@/core/state/draft-injection.ts";
import { draftKeyForIssue, readDraftState, subscribeDraftState } from "@/core/state/drafts.ts";
import { BINARY_ARTIFACT_EXT_RE, artifactPathToRef } from "@/core/state/issue-artifacts.ts";
import { previewTop, readingKey, savePreview } from "@/core/state/reading-memory.ts";
import { recordRumError } from "@/core/telemetry/rum.ts";
import { useLatest } from "@/ui/use-latest.ts";
import {
  FRAME_REFERRER_POLICY, FRAME_SANDBOX_ATTR, buildAnnotationSyncMessage, buildChallengeMessage, buildDraftResultMessage, buildDraftSyncMessage, buildReadTextMessage, buildThemeMessage,
  createFrameEntry, trackFrameGestures, isSameOriginDeliverableUrl, normalizeArtifactSourceId, readHostThemeSnapshot,
  subscribeHostTheme, validateOpenLink, verifyFrameMessage,
  type ArtifactViewState, type DraftAnnotation, type DraftRequest, type DraftResult, type FrameAnnotationRequest, type FrameEntry, type SelectedDraftItem,
} from "@/core/security/frame-bridge.ts";
import { asRecord, cx, errorMessage, isSafeOpenUrl, isTrustedDeliverableUrl, resolveApiFetchCredentials } from "@/core/state/utils.ts";
import { BoundedMap } from "@/core/state/bounded-map.ts";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { Button } from "../primitives/Button.tsx";

interface FrameHostProps {
  src?: string; srcDoc?: string; pageUrl?: string; title: string; capability?: string; issueId?: string; draftKey?: string;
  /** Stable artifact identity (ref / path) owning injected draft blocks across reloads; defaults to the src. */
  sourceId?: string; searchPath?: string; className?: string; minHeight?: number; maxHeight?: number; fillHeight?: boolean;
  /** Explicit click-to-draft push from `window.leafBridge.setDraft / appendDraft` (never auto-prefill). */
  onDraft?: (request: DraftRequest) => DraftResult | Promise<DraftResult>;
  annotations?: readonly DraftAnnotation[]; focusAnnotation?: DraftAnnotation; onAnnotation?: (request: FrameAnnotationRequest) => void;
  onRefClick?: (refTarget: string) => void; onEscape?: () => void; onTamper?: (reason: string) => void;
  reloadKey?: number;
  /** Dismiss the outgoing document once the incoming frame can be shown. */
  onFrameLoad?: () => void;
  readTextRef?: Ref<(signal?: AbortSignal) => Promise<string | null> | null>;
}

const DEFAULT_MIN_HEIGHT = 240, DEFAULT_MAX_HEIGHT = 2400, MAX_BRIDGE_TEXT_LENGTH = 20_000, DOUBLE_BUFFER_TIMEOUT_MS = 600;
const MAX_BRIDGE_COPY_LENGTH = 1_048_576, COPY_RATE_WINDOW_MS = 10_000, MAX_COPY_REQUESTS = 8;
const copyRequestTimes: number[] = [];
const artifactViewMemory = new BoundedMap<string, ArtifactViewState>(128);
const TAMPER_MESSAGES: Record<string, string> = { key_mismatch: "页面验证失败，已停止显示", cap_mismatch: "页面验证失败，已停止显示", tampered: "页面通信异常，已停止显示" };

// Bound both tab and document overlays, even when a frame never paints or loads.
// Only a new destination should restart the clock.
export function useFrameSwapTimeout(destination: string | undefined, release: () => void) {
  const latest = useLatest(release);
  useLayoutEffect(() => {
    if (destination === undefined) return;
    const timer = setTimeout(() => latest.current(), DOUBLE_BUFFER_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [destination]);
}

function pageStateEndpoint(src?: string, issueId?: string): string | null {
  if (!src || !isTrustedDeliverableUrl(src)) return null;
  const page = new URL(src, location.href);
  if (!/\/api\/deliverables\/[^/]+\/\d+\/page$/.test(page.pathname)) return null;
  // Never carry arbitrary query parameters (especially part=draft) across.
  const url = new URL("./page/state", page);
  if (issueId) url.searchParams.set("issueId", issueId);
  const cap = page.searchParams.get("cap");
  if (cap) url.searchParams.set("cap", cap);
  return url.href;
}

function hashString(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) hash = ((hash << 5) + hash + value.charCodeAt(i)) | 0;
  return `${value.length.toString(36)}-${(hash >>> 0).toString(36)}`;
}

function rejectionFor(entry: FrameEntry, data: unknown): { action: "draft"; id: string; error: string } | null {
  const msg = asRecord(data);
  if (!msg || msg.key !== entry.expectedKey || msg.cap !== entry.cap) return null;
  const action = typeof msg.leaf === "string" ? msg.leaf : msg.piplus;
  if (action !== "draft" || typeof msg.id !== "string" || !msg.id.trim()) return null;
  const text = typeof msg.text === "string" ? msg.text : "";
  return { action, id: msg.id, error: !text.trim() ? "empty_text" : text.length > MAX_BRIDGE_TEXT_LENGTH ? "too_long" : "invalid_payload" };
}
type SyncedDraftItem = SelectedDraftItem & { text?: string };
function selectedSig(items: readonly SyncedDraftItem[]): string { return items.map((i) => `${i.group ?? ""}\0${i.id}\0${i.text ?? ""}`).join("\x1f"); }
function readSyncedDraftItems(draftKey: string, sourceId: string): SyncedDraftItem[] {
  const base = readSelectedDraftItems(draftKey, sourceId);
  return base.length ? artifactDraftTools.selectedItems(readDraftState(draftKey), sourceId, { includeText: true }) : base;
}
function safePostMessage(win: unknown, message: unknown): boolean {
  try { const w = win as Window | null; if (!w) return false; w.postMessage(message, "*"); return true; } catch { return false; }
}
function copyTextInHost(text: string): Promise<boolean> {
  return (async () => {
    try {
      if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
    } catch { /* use the browser-compatible textarea fallback */ }
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text; textarea.setAttribute("readonly", "");
      textarea.style.cssText = "position:fixed;inset:-9999px;opacity:0;pointer-events:none";
      document.body.appendChild(textarea); textarea.select();
      const copied = document.execCommand("copy"); textarea.remove();
      return copied;
    } catch { return false; }
  })();
}
function canAcceptCopyRequest(now: number): boolean {
  while (copyRequestTimes[0] !== undefined && copyRequestTimes[0] <= now - COPY_RATE_WINDOW_MS) copyRequestTimes.shift();
  if (copyRequestTimes.length >= MAX_COPY_REQUESTS) return false;
  copyRequestTimes.push(now); return true;
}
const DELIVERABLE_ROOT_PREFIX_RE = /^([A-Za-z0-9._-]{2,}:~\/|~\/|[A-Za-z0-9._-]{2,}:\/|[A-Za-z]:\/|\/)(.*)$/;
function decodeUrlSegment(raw: string, allowSlashes: boolean): string | null {
  try {
    const v = decodeURIComponent(raw);
    if (!v || v.includes("\0") || (!allowSlashes && (v === "." || v === ".." || v.includes("/") || v.includes("\\")))) return null;
    return v;
  } catch { return null; }
}
function resolveRelativeSiblingPath(parentPath: string, upLevels: number, rawRelSegs: readonly string[]): string | null {
  if (rawRelSegs.length === 0) return null;
  const relSegs: string[] = [];
  for (const s of rawRelSegs) { const d = decodeUrlSegment(s, false); if (!d) return null; relSegs.push(d); }
  const pNorm = parentPath.replace(/\\/g, "/"), pm = DELIVERABLE_ROOT_PREFIX_RE.exec(pNorm);
  const rootPrefix = pm ? pm[1]! : "", rest = pm ? pm[2]! : pNorm, clean = rest.split("/").filter(Boolean);
  if (clean.some((c) => c === "." || c === "..") || (!rootPrefix && clean.length < 2) || (rootPrefix && clean.length < 1)) return null;
  const dirSegs = clean.slice(0, -1);
  let dIdx = -1;
  for (let i = 0; i < dirSegs.length; i++) { const low = dirSegs[i]!.toLowerCase(); if (low === "deliverables" || low === "deliver") dIdx = i; }
  const minKeep = dIdx >= 0 ? dIdx + 1 : !rootPrefix ? 1 : Math.min(1, dirSegs.length);
  return upLevels > dirSegs.length - minKeep ? null : `${rootPrefix}${[...dirSegs.slice(0, dirSegs.length - upLevels), ...relSegs].join("/")}`;
}
function resolveInWorkbenchDeliverableRef(urlStr: string, frameCap: string): string | null {
  if (!isTrustedDeliverableUrl(urlStr)) return null;
  const base = typeof location !== "undefined" && (location.protocol === "http:" || location.protocol === "https:") ? location.href : "http://leaf.invalid";
  let parsed: URL;
  try { parsed = new URL(urlStr, base); } catch { return null; }
  const dl = parsed.searchParams.get("download")?.trim().toLowerCase(), sa = parsed.searchParams.get("standalone")?.trim().toLowerCase();
  if (dl === "1" || dl === "true" || sa === "1" || sa === "true") return null;
  const marker = "/api/deliverables/", idx = parsed.pathname.indexOf(marker);
  if (idx < 0) return null;
  const segs = parsed.pathname.slice(idx + marker.length).replace(/\/+$/, "").split("/").filter(Boolean);
  if (segs.length < 2) return null;
  const parentPath = decodeUrlSegment(segs[0]!, true);
  if (!parentPath) return null;
  const isCap = (s: string) => Boolean((frameCap && s === frameCap) || s.startsWith("v2.") || /^cap[_-]/i.test(s) || /^[0-9a-f]{32,64}$/i.test(s));
  let targetPath: string | null = null;
  if (/^\d+$/.test(segs[1]!)) {
    if (segs.length === 2 || (segs.length === 3 && (segs[2] === "raw" || segs[2] === "page"))) targetPath = parentPath;
    else if (segs[2] === "page") {
      if (segs[3] === "reply" || segs[3] === "state") return null;
      if (segs.length >= 5 && isCap(segs[3]!)) targetPath = resolveRelativeSiblingPath(parentPath, 0, segs.slice(4));
      else if (segs.length >= 4 && !isCap(segs[3]!)) targetPath = resolveRelativeSiblingPath(parentPath, 1, segs.slice(3));
    } else if (segs[2] !== "raw") targetPath = resolveRelativeSiblingPath(parentPath, 2, segs.slice(2));
  } else targetPath = resolveRelativeSiblingPath(parentPath, 3, segs.slice(1));
  if (!targetPath || BINARY_ARTIFACT_EXT_RE.test(targetPath)) return null;
  const refTarget = artifactPathToRef(targetPath);
  return classifyRefKind(refTarget) === "file" ? refTarget : null;
}

/** Sole sandboxed iframe host: enforces sandbox="allow-scripts allow-downloads" and referrerPolicy="no-referrer". */
export function FrameHost({
  src, srcDoc, pageUrl, title, capability, issueId, draftKey, sourceId, searchPath, className = "",
  minHeight = DEFAULT_MIN_HEIGHT, maxHeight, fillHeight = false,
  onDraft, annotations = [], focusAnnotation, onAnnotation, onRefClick, onTamper, readTextRef, reloadKey = 0, onFrameLoad,
  onEscape = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
}: FrameHostProps) {
  const frameRef = useRef<HTMLIFrameElement>(null), entryRef = useRef<FrameEntry | null>(null);
  const pendingTextRef = useRef(new Map<string, (text: string | null) => void>()), textSeqRef = useRef(0);
  const clearPendingText = () => { for (const done of Array.from(pendingTextRef.current.values())) done(null); };
  const callbacksRef = useLatest({ onDraft, onAnnotation, onRefClick, onTamper, onEscape, onFrameLoad, minHeight, maxHeight, fillHeight });
  const reactId = useId(), [stoppedReason, setStoppedReason] = useState<string | null>(null);
  const [frameHeight, setFrameHeight] = useState<number>(minHeight), [reloadNonce, setReloadNonce] = useState(0);
  const safeSrc = !srcDoc && isSafeOpenUrl(src) ? src : undefined;
  const stateUrl = useMemo(() => pageStateEndpoint(srcDoc ? pageUrl : safeSrc, issueId), [srcDoc, pageUrl, safeSrc, issueId]);
  const challengedKeyRef = useRef<string | null>(null), capabilityRef = useLatest(capability), issueIdRef = useLatest(issueId);
  const canQuote = Boolean(onDraft), readOnly = !onDraft;
  const resolvedDraftKey = draftKey ?? (onDraft && issueId ? draftKeyForIssue(issueId) : undefined);
  const draftKeyRef = useLatest(resolvedDraftKey), lastDraftSigRef = useRef<string | null>(null), lastAnnotationSigRef = useRef<string | null>(null);

  // Stable identity of the document: a tab switch (new src / srcDoc) remounts a clean iframe.
  const srcDocKey = useMemo(() => (srcDoc ? hashString(srcDoc) : ""), [srcDoc]);
  const session = readingKey(issueId), frameKey = `${reloadKey}:${reloadNonce}:${safeSrc ?? ""}:${srcDocKey}`;
  // Never per-mount (no reactId / reloadNonce): reloads must keep owning the same tracked draft blocks.
  const explicitSourceId = normalizeArtifactSourceId(sourceId ?? "") || (safeSrc ? normalizeArtifactSourceId(safeSrc) : "");
  const stableSourceId = explicitSourceId || (srcDocKey ? `doc:${srcDocKey}` : reactId);
  // Only this document's excerpts may cross the frame boundary.
  const annotationItems = useMemo(() => annotations.filter(item => item.sourceId === stableSourceId), [annotations, stableSourceId]);
  const frameOptions = useLatest({ quote: canQuote, readOnly, annotationItems });
  const documentFrame = useMemo(() => ({ key: frameKey, src: safeSrc, srcDoc, title }), [frameKey, safeSrc, srcDoc, title]);
  const [ready, setReady] = useState<FrameEntry>();
  const [painted, setPainted] = useState<typeof documentFrame>();
  const previous = painted?.key !== frameKey ? painted : undefined;
  // The outgoing frame stays painted but loses bridge access as soon as the ref moves.
  const activeEntry = useCallback(() => {
    const entry = entryRef.current;
    return entry && entry.contentWindow === frameRef.current?.contentWindow ? entry : null;
  }, []);
  useEffect(() => {
    if (!searchPath || !ready || ready !== activeEntry() || ready.tampered) return;
    return watchArtifactMatch(searchPath, text => {
      if (ready === activeEntry() && !ready.tampered)
        safePostMessage(ready.contentWindow, { leaf: "findText", key: ready.expectedKey, cap: ready.cap, text });
    });
  }, [ready, searchPath, frameKey]);
  const sourceIdRef = useLatest(stableSourceId);
  // Stable logical deliverables retain scroll position across live regenerations; pure inline srcDoc falls back to content hash.
  const previewId = useMemo(() => !fillHeight ? "" : explicitSourceId ? `html:${explicitSourceId}`
    : srcDoc ? `html:doc:${hashString(srcDoc.replace(/<base href="[^"]*">/i, ""))}` : "", [fillHeight, explicitSourceId, srcDoc]);

  const shownWindow = useRef<Window | null>(null);
  const reveal = useLatest((win: Window, early: boolean) => {
    if (shownWindow.current === win) return;
    // Wait for the load challenge when restoring a prior reading position or tab.
    if (early && (!srcDoc || !fillHeight || previewTop(session, previewId) > 0 ||
      artifactViewMemory.has(session + ":" + stableSourceId))) return;
    shownWindow.current = win;
    setPainted(documentFrame);
    callbacksRef.current.onFrameLoad?.();
  });

  useEffect(() => setStoppedReason(null), [frameKey]);
  useFrameSwapTimeout(previous ? frameKey : undefined, () => {
    const win = frameRef.current?.contentWindow;
    if (win) reveal.current(win, false);
    else setPainted(documentFrame);
  });

  useImperativeHandle(readTextRef, () => (signal?: AbortSignal) => {
    const entry = activeEntry();
    if (!entry || !entry.ready || entry.tampered || signal?.aborted) return null;
    return new Promise<string | null>((resolve) => {
      const id = `rt-${++textSeqRef.current}`;
      const finish = (text: string | null) => { if (!pendingTextRef.current.delete(id)) return; clearTimeout(timer); signal?.removeEventListener("abort", onAbort); resolve(text); };
      const onAbort = () => finish(null);
      const timer = setTimeout(() => finish(null), 1000);
      pendingTextRef.current.set(id, finish);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (!safePostMessage(entry.contentWindow, buildReadTextMessage(entry, id))) finish(null);
    });
  }, []);

  /** Bound directly as `onLoad` so a synchronously-loading srcDoc can never race an effect-attached listener. */
  const handleLoad = useCallback(() => {
    const iframe = frameRef.current, contentWindow = iframe?.contentWindow;
    if (!iframe || !contentWindow) return;
    // Exactly one challenge per mounted iframe (frameKey): repeated load events never re-key a live bridge.
    if (challengedKeyRef.current === frameKey && activeEntry()) return;
    reveal.current(contentWindow, false);
    challengedKeyRef.current = frameKey;
    const entry = createFrameEntry({ id: `${reactId}-${frameKey}`, contentWindow, cap: capabilityRef.current ?? "", issueId: issueIdRef.current });
    entryRef.current = entry;
    const activeDraftKey = draftKeyRef.current;
    const draftItems = activeDraftKey ? readSyncedDraftItems(activeDraftKey, sourceIdRef.current) : undefined;
    lastDraftSigRef.current = draftItems ? selectedSig(draftItems) : null;
    lastAnnotationSigRef.current = JSON.stringify(frameOptions.current.annotationItems ?? []);
    const challenge = buildChallengeMessage(entry, readHostThemeSnapshot(), {
      ...frameOptions.current,
      scrollTop: previewId ? previewTop(session, previewId) : undefined,
      viewState: artifactViewMemory.get(session + ":" + sourceIdRef.current),
      ...(draftItems !== undefined ? { draftItems } : {}),
    });
    safePostMessage(contentWindow, draftItems ? { ...challenge, draftItems } : challenge);
  }, [reactId, frameKey, session, previewId]);

  useEffect(() => {
    if (stoppedReason !== null || !resolvedDraftKey) return;
    const syncDraft = () => {
      const entry = activeEntry();
      if (!entry || entry.tampered) return;
      const items = readSyncedDraftItems(resolvedDraftKey, sourceIdRef.current), sig = selectedSig(items);
      if (sig === lastDraftSigRef.current) return;
      lastDraftSigRef.current = sig;
      safePostMessage(entry.contentWindow, { ...buildDraftSyncMessage(entry, items), items });
    };
    syncDraft();
    return subscribeDraftState(resolvedDraftKey, syncDraft);
  }, [stoppedReason, resolvedDraftKey, stableSourceId]);

  useEffect(() => {
    if (stoppedReason !== null) return;
    const entry = activeEntry();
    if (!entry || entry.tampered) return;
    const sig = JSON.stringify(annotationItems.map(item => [item.id, item.quote, item.beforeText ?? "", item.afterText ?? ""]));
    if (sig === lastAnnotationSigRef.current) return;
    lastAnnotationSigRef.current = sig;
    safePostMessage(entry.contentWindow, buildAnnotationSyncMessage(entry, annotationItems));
  }, [stoppedReason, ready, annotationItems]);

  useEffect(() => {
    const entry = activeEntry();
    if (!entry || entry.tampered || !focusAnnotation?.quote || focusAnnotation.sourceId !== stableSourceId) return;
    safePostMessage(entry.contentWindow, { leaf: "findText", piplus: "findText", key: entry.expectedKey, cap: entry.cap, text: focusAnnotation.quote });
  }, [focusAnnotation, ready, stableSourceId]);

  useEffect(() => {
    const entry = activeEntry();
    if (entry && !entry.tampered) safePostMessage(entry.contentWindow, buildThemeMessage(entry, readHostThemeSnapshot(), frameOptions.current));
  }, [canQuote, readOnly]);

  useEffect(() => {
    if (stoppedReason !== null) return;

    // Live theme / skin sync: push { leaf: "theme" } whenever <html> data-theme / data-skin changes.
    const unsubscribeTheme = subscribeHostTheme(() => {
      const entry = activeEntry();
      if (!entry || entry.tampered) return;
      safePostMessage(entry.contentWindow, buildThemeMessage(entry, readHostThemeSnapshot(), frameOptions.current));
    });

    const isLive = (entry: FrameEntry) => activeEntry() === entry && !entry.tampered;
    const gestures = trackFrameGestures();
    const isFrameFocused = () => typeof document !== "undefined" && Boolean(frameRef.current) && document.activeElement === frameRef.current;
    const postTo = (entry: FrameEntry, message: unknown) => { if (isLive(entry)) safePostMessage(entry.contentWindow, message); };

    const handleMessage = (event: MessageEvent) => {
      if (!event.source || event.source !== frameRef.current?.contentWindow || event.origin !== "null") return;
      const payload = asRecord(event.data);
      // A pre-challenge message can only reveal its own frame. Never send
      // bridge credentials or draft content until the native load event.
      if (payload?.type === "leaf:frame-painted") {
        reveal.current(event.source, true);
        return;
      }
      // A script may fail during initial parsing, before the load challenge.
      if (payload?.type === "leaf:frame-error") {
        const { name, message, source, lineno } = payload;
        if (typeof name === "string" && typeof message === "string") {
          recordRumError("artifact-frame", { name, message }, typeof source === "string" ? source : undefined,
            typeof lineno === "number" && Number.isFinite(lineno) ? lineno : undefined);
        }
        return;
      }
      const entry = activeEntry();
      if (!entry) return;
      const copyAction = payload && (payload.leaf === "copyText" || payload.piplus === "copyText") &&
        (payload.leaf === undefined || payload.piplus === undefined || payload.leaf === payload.piplus);
      if (copyAction) {
        const id = typeof payload.id === "string" && /^[\w:-]{1,128}$/.test(payload.id) ? payload.id : "";
        const text = typeof payload.text === "string" ? payload.text : "";
        const copyGestureAt = typeof payload.gestureAt === "number" ? payload.gestureAt : undefined;
        const allowed = payload.key === entry.expectedKey && payload.cap === entry.cap && Boolean(id) &&
          text.length <= MAX_BRIDGE_COPY_LENGTH && gestures.accept(frameRef.current, copyGestureAt) && canAcceptCopyRequest(Date.now());
        void (allowed ? copyTextInHost(text) : Promise.resolve(false)).then((ok) => {
          safePostMessage(entry.contentWindow, { leaf: "copyResult", piplus: "copyResult", key: entry.expectedKey, cap: entry.cap, id, ok });
        });
        return;
      }

      const result = verifyFrameMessage(entry, event.source, event.data, event.origin);
      if (!result.ok) {
        // unknown_action has passed the shared source, origin, key and capability checks.
        if (result.reason === "unknown_action" && entry.ready && payload &&
          (payload.leaf === "page-state:get" || payload.leaf === "page-state:set")) {
          void forwardPageState(stateUrl, payload, stateUrl ? resolveApiFetchCredentials(stateUrl) : undefined)
            .then(reply => { if (reply) postTo(entry, { ...reply, key: entry.expectedKey, cap: entry.cap }); });
          return;
        }
        const tamperMsg = TAMPER_MESSAGES[result.reason];
        if (tamperMsg) {
          entry.tampered = true; clearPendingText();
          setPainted(undefined); setStoppedReason(tamperMsg); callbacksRef.current.onTamper?.(tamperMsg);
        } else if (result.reason === "invalid_payload") {
          const rej = rejectionFor(entry, event.data);
          if (rej?.action === "draft") postTo(entry, buildDraftResultMessage(entry, rej.id, { ok: false, status: "rejected", error: rej.error }));
        }
        return;
      }

      switch (result.action.kind) {
        case "ready": setReady(entry); break;
        case "scroll": if (previewId) savePreview(session, previewId, result.action.top); break;
        case "resize":
          if (!callbacksRef.current.fillHeight && Number.isFinite(result.action.height)) {
            const limit = callbacksRef.current.maxHeight ?? (window.innerWidth < 768 ? 50_000 : DEFAULT_MAX_HEIGHT);
            setFrameHeight(Math.max(callbacksRef.current.minHeight, Math.min(limit, Math.round(result.action.height))));
          }
          break;
        case "viewState":
          artifactViewMemory.set(session + ":" + sourceIdRef.current, result.action.state);
          break;
        case "download":
        case "openLink": {
          const check = validateOpenLink(result.action.url, { userActivationActive: gestures.accept(frameRef.current, result.action.gestureAt) });
          if (!check.ok) break;
          if (result.action.kind === "download") {
            if (!isTrustedDeliverableUrl(check.url)) break;
            const link = document.createElement("a"), url = new URL(check.url, location.href);
            // Cross-origin API deployments need an attachment response.
            if (url.origin !== location.origin) {
              url.searchParams.set("download", "1");
              link.target = "_blank"; link.rel = "noopener noreferrer";
            }
            link.href = url.href; link.download = result.action.name; link.click();
            break;
          }
          const onRef = callbacksRef.current.onRefClick;
          const refTarget = onRef ? resolveInWorkbenchDeliverableRef(check.url, entry.cap) : null;
          if (onRef && refTarget) { onRef(refTarget); break; }
          window.open(check.url, "_blank", isSameOriginDeliverableUrl(check.url) ? "noopener" : "noopener,noreferrer");
          break;
        }
        case "openRef":
          if (gestures.accept(frameRef.current, result.action.gestureAt)) callbacksRef.current.onRefClick?.(result.action.target);
          break;
        case "escape":
          if (isFrameFocused()) callbacksRef.current.onEscape();
          break;
        case "commandPalette":
          if (isFrameFocused()) window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
          break;
        case "textResult":
          pendingTextRef.current.get(result.action.id)?.(result.action.text);
          break;
        case "draft": {
          const { id: draftId, text, mode, itemId, group, quote, synced, gestureAt } = result.action;
          if (!gestures.accept(frameRef.current, gestureAt)) {
            postTo(entry, buildDraftResultMessage(entry, draftId, { ok: false, status: "rejected", error: "no_user_gesture" }));
            break;
          }
          const draftFn = callbacksRef.current.onDraft;
          const req: DraftRequest = { frameId: entry.id, sourceId: sourceIdRef.current, draftId, text, mode, itemId, group, ...(quote ? { quote: true } : {}), ...(synced ? { synced: true } : {}), issueId: issueIdRef.current, createdAt: Date.now() };
          void (async () => {
            let res: DraftResult;
            try { res = draftFn ? await draftFn(req) : { ok: false, status: "rejected", error: "unsupported" }; }
            catch (err) { res = { ok: false, status: "rejected", error: errorMessage(err, "draft_failed") }; }
            postTo(entry, buildDraftResultMessage(entry, draftId, res));
          })();
          break;
        }
        case "annotate": {
          const { text, beforeText, afterText, gestureAt } = result.action;
          if (!gestures.accept(frameRef.current, gestureAt)) break;
          callbacksRef.current.onAnnotation?.({ frameId: entry.id, sourceId: sourceIdRef.current, text, ...(beforeText ? { beforeText } : {}), ...(afterText ? { afterText } : {}), createdAt: Date.now() });
          break;
        }
      }
    };
    window.addEventListener("message", handleMessage);
    return () => { gestures.dispose(); unsubscribeTheme(); window.removeEventListener("message", handleMessage); };
  }, [stoppedReason, session, previewId, stateUrl]);

  useEffect(() => () => {
    clearPendingText();
  }, [frameKey]);

  if (stoppedReason !== null) return <div role="alert" data-frame-stopped="" style={fillHeight ? undefined : { minHeight }}
    className={cx("flex flex-col items-center justify-center gap-3 rounded-md border border-danger-edge bg-danger-surface p-6 text-center text-meta text-danger-ink", fillHeight && "h-full min-h-0 w-full flex-1 overflow-auto", className)}>
    <AlertTriangle className="h-5 w-5 shrink-0" />
    <div className="space-y-1"><p className="font-medium text-ink">{stoppedReason}</p></div>
    <Button size="sm" variant="secondary" onClick={() => { setPainted(undefined); setStoppedReason(null); setReloadNonce((n) => n + 1); }}><RotateCcw className="h-3.5 w-3.5" /><span>重新加载</span></Button>
  </div>;

  return <div data-frame-host="" data-frame-fill={fillHeight ? "true" : "false"}
    className={cx(fillHeight ? "relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-sheet" : "relative w-full min-w-0 overflow-hidden rounded-md border border-card-edge bg-sheet", className)}>
    {(previous ? [documentFrame, previous] : [documentFrame]).map(doc => {
      const current = doc === documentFrame;
      return <iframe key={doc.key} ref={current ? frameRef : undefined} onLoad={current ? handleLoad : undefined}
        title={doc.title} src={doc.src} srcDoc={doc.srcDoc} allowFullScreen sandbox={FRAME_SANDBOX_ATTR} referrerPolicy={FRAME_REFERRER_POLICY}
        inert={!!previous} aria-hidden={!current || undefined}
        className={cx(fillHeight ? "block h-full min-h-0 w-full min-w-0 flex-1 border-0 bg-sheet" : "block w-full min-w-0 border-0 bg-sheet",
          !current && "absolute inset-0 z-10 pointer-events-none")}
        style={fillHeight ? undefined : { height: `${frameHeight}px`, minHeight: `${minHeight}px` }} />;
    })}
  </div>;
}

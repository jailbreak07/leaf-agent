import { detectAccidentalSecret } from "@/core/security/secret-detect.ts";
import { ROOT_ACTOR_LABEL, describeActorContext, displayActorName, isRootActor } from "@/core/state/actor-label.ts";
import { clearCropOrigin, lookupCropOrigin, lookupCropSourceFile, readCropResultTag, recordCropOrigin, registerCropSource, registerManagedCropUrl, type CropOriginRecord } from "@/core/state/crop-origin.ts";
import { RETRY_PREFIX, appendDraftAttachments, clearDraftAttachments, onWorkspaceDraftsReset, readDraftAttachments, removeDraftAttachment } from "@/core/state/draft-attachments.ts";
import { DRAFT_PREFIX, clearDraft, readDraft, readStorage, writeDraft, writeStorage } from "@/core/state/drafts.ts";
import { createLocalBlobUrl, evictLocalBlob, registerLocalBlob, resolveLocalBlobUrl, revokeLocalBlobUrl } from "@/core/state/local-blob-cache.ts";
import { modKeyLabel, readSendShortcut, subscribeSendShortcut } from "@/core/state/platform.ts";
import { errorMessage, hasModalBlockingCmdK, isImeComposing, nextFocusIndex, pickString, resolveApiPathUrl } from "@/core/state/utils.ts";
import { useInlineRefAutocomplete } from "@/data/inline-ref-autocomplete.ts";
import { syncStore, useActors, useIssueById, useOpenIssues, type SyncStore } from "@/data/sync-store.ts";
import { extractClipboardUploadFiles, extractDataTransferFiles, formatAttachmentsMarkdown, hasDraggedFiles, insertPastedPlainText, isModelImageFile, isOtherEditablePasteTarget, readPastedPng, toDomElement, uploadComposerFile, withComposerUploadSlot } from "@/data/upload-attachment.ts";
import { InlineRefMenu } from "@/ui/feedback/InlineRefMenu.tsx";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";
import { Button } from "@/ui/primitives/Button.tsx";
import { Dialog } from "@/ui/primitives/Dialog.tsx";
import { Loader2, Paperclip, RotateCcw, Send, X } from "lucide-react";
import { Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import { isTerminalWorkerActor, subscribeQuickDispatchRequested, type QuickDispatchRequest } from "./quick-dispatch-listener.ts";
import { clearQuickDispatchRetry, dispatchQuickMessage, type QuickDispatchRetry, type QuickDispatchTarget } from "./quick-dispatch.ts";

const QD_DRAFT_KEY = `${DRAFT_PREFIX}quick-dispatch`, QD_ATT_KEY = "quick-dispatch", QD_META_KEY = `${RETRY_PREFIX}quick-dispatch`, QD_UPLOAD_LIMIT = "25 MB";
const ImageCropDialog = lazyWithReload(() => import("@/ui/feedback/ImageCropDialog.tsx").then((m) => ({ default: m.ImageCropDialog })));

let attachSeq = 0;
type QuickDispatchAttachment = { id: string; kind: "image" | "file"; name: string; url: string; mime?: string; size?: number; previewUrl?: string; uploading?: boolean; error?: string; file?: File; reselect?: boolean; };
interface PersistedQuickFailed { id: string; kind: "image" | "file"; name: string; mime?: string; size?: number; error: string; }
interface PersistedQuickMeta { target?: QuickDispatchTarget; failedUploads?: PersistedQuickFailed[]; }

function sanitizeTarget(raw: unknown): QuickDispatchTarget | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>, id = pickString(r.id), label = pickString(r.label), kind = r.kind === "main" || r.kind === "actor" || r.kind === "issue" ? r.kind : null;
	if (!id || !label || !kind || detectAccidentalSecret(label)) return undefined;
	const actorId = pickString(r.actorId), issueId = pickString(r.issueId);
	return { id, kind, label, ...(actorId ? { actorId } : {}), ...(issueId ? { issueId } : {}) };
}
function readQuickMeta(): PersistedQuickMeta {
	const raw = readStorage(QD_META_KEY);
	if (!raw) return {};
	if (detectAccidentalSecret(raw)) { writeStorage(QD_META_KEY, ""); return {}; }
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { writeStorage(QD_META_KEY, ""); return {}; }
		const target = sanitizeTarget(parsed.target), seen = new Set<string>(), failedUploads: PersistedQuickFailed[] = [];
		for (const item of Array.isArray(parsed.failedUploads) ? parsed.failedUploads : []) {
			if (!item || typeof item !== "object") continue;
			const f = item as Record<string, unknown>, id = pickString(f.id), name = pickString(f.name), err = pickString(f.error), kind = f.kind === "image" || f.kind === "file" ? f.kind : null;
			if (!id || !name || !err || !kind || seen.has(id) || detectAccidentalSecret(name) || detectAccidentalSecret(err)) continue;
			seen.add(id);
			const mime = pickString(f.mime), size = typeof f.size === "number" && Number.isFinite(f.size) && f.size >= 0 ? f.size : undefined;
			failedUploads.push({ id, kind, name, ...(mime ? { mime } : {}), ...(size !== undefined ? { size } : {}), error: err });
		}
		return { ...(target ? { target } : {}), ...(failedUploads.length ? { failedUploads } : {}) };
	} catch { writeStorage(QD_META_KEY, ""); return {}; }
}
function writeQuickMeta(meta: PersistedQuickMeta): void {
	const target = meta.target ? sanitizeTarget(meta.target) : undefined, failedUploads = (meta.failedUploads ?? []).filter((f) => !detectAccidentalSecret(f.name) && !detectAccidentalSecret(f.error));
	if (!target && !failedUploads.length) { writeStorage(QD_META_KEY, ""); return; }
	const raw = JSON.stringify({ ...(target ? { target } : {}), ...(failedUploads.length ? { failedUploads } : {}) });
	writeStorage(QD_META_KEY, detectAccidentalSecret(raw) ? "" : raw);
}
function hydrateQuickAttachments(): QuickDispatchAttachment[] {
	const uploaded = readDraftAttachments(QD_ATT_KEY).map((a): QuickDispatchAttachment => { if (a.kind === "image" && a.url) registerManagedCropUrl(a.url); return { ...a }; });
	const seen = new Set(uploaded.map((a) => a.id));
	const failed = (readQuickMeta().failedUploads ?? []).filter((f) => !seen.has(f.id)).map((f): QuickDispatchAttachment => ({ id: f.id, kind: f.kind, name: f.name, url: "", ...(f.mime ? { mime: f.mime } : {}), ...(f.size !== undefined ? { size: f.size } : {}), error: f.error, reselect: true }));
	return [...uploaded, ...failed];
}
function persistQuickSnapshot(nextText: string, nextAtts: readonly QuickDispatchAttachment[], nextTarget?: QuickDispatchTarget, markInterrupted = false): void {
	const ready = nextAtts.filter((a) => !a.uploading && !a.error && Boolean(a.url)).map((a) => ({ id: a.id, kind: a.kind, name: a.name, url: a.url, ...(a.mime ? { mime: a.mime } : {}), ...(a.size !== undefined ? { size: a.size } : {}) }));
	const failed: PersistedQuickFailed[] = nextAtts.filter((a) => Boolean(a.error) || (markInterrupted && a.uploading)).map((a) => ({ id: a.id, kind: a.kind, name: a.name, ...(a.mime ? { mime: a.mime } : {}), ...(a.size !== undefined ? { size: a.size } : {}), error: a.error || "上传因页面刷新中断" }));
	if (!nextText.trim() && !ready.length && !failed.length && !nextAtts.some((a) => a.uploading)) { clearDraft(QD_DRAFT_KEY); clearDraftAttachments(QD_ATT_KEY); writeQuickMeta({}); return; }
	if (nextText) writeDraft(QD_DRAFT_KEY, nextText); else clearDraft(QD_DRAFT_KEY);
	clearDraftAttachments(QD_ATT_KEY);
	if (ready.length) appendDraftAttachments(QD_ATT_KEY, ready);
	writeQuickMeta({ ...(nextTarget ? { target: nextTarget } : {}), ...(failed.length ? { failedUploads: failed } : {}) });
}
const isUrlReferenced = (list: readonly QuickDispatchAttachment[], url: string) => list.some((a) => a.url === url || (a.url && lookupCropOrigin(a.url)?.originalUrl === url));

interface QuickDispatchModalProps {
	activeIssueId?: string | null; activeActorId?: string | null; onBeforeOpen?: () => void; store?: SyncStore; fetchImpl?: typeof fetch;
	listenHostEvents?: boolean; externalRequest?: (QuickDispatchRequest & { seq: number }) | null;
}
/** Lightweight Console quick-dispatch overlay listening to desktop host `quick_dispatch_requested` events. */
export function QuickDispatchModal({ activeIssueId, activeActorId, onBeforeOpen, store = syncStore, fetchImpl, listenHostEvents = true, externalRequest }: QuickDispatchModalProps) {
	const sendShortcut = useSyncExternalStore(subscribeSendShortcut, readSendShortcut, readSendShortcut);
	const actors = useActors(store), openIssues = useOpenIssues(store), rawActor = useMemo(() => (activeActorId ? actors.find((a) => a.id === activeActorId && !isRootActor(a)) : undefined), [actors, activeActorId]);
	const activeActor = rawActor && !isTerminalWorkerActor(rawActor) ? rawActor : undefined, actorIssueId = (rawActor?.issueId ?? rawActor?.issue_id ?? "").trim() || undefined;
	const resolvedIssueId = activeIssueId ?? (!activeActor && actorIssueId ? actorIssueId : null);
	const activeIssue = useIssueById(resolvedIssueId ?? undefined, store), actorIssue = useIssueById(actorIssueId, store);
	const [open, setOpen] = useState(false), [openSeq, setOpenSeq] = useState(0), [text, setText] = useState(() => readDraft(QD_DRAFT_KEY));
	const [attachments, setAttachments] = useState<QuickDispatchAttachment[]>(() => hydrateQuickAttachments());
	const [targets, setTargets] = useState<QuickDispatchTarget[]>([]), [target, setTarget] = useState<QuickDispatchTarget | undefined>(() => readQuickMeta().target);
	const [sending, setSending] = useState(false), [error, setError] = useState<string | null>(null), [isDraggingFiles, setIsDraggingFiles] = useState(false), [cropTarget, setCropTarget] = useState<QuickDispatchAttachment | null>(null);
	const inputRef = useRef<HTMLTextAreaElement>(null), fileInputRef = useRef<HTMLInputElement>(null), replaceFailedIdRef = useRef<string | null>(null), pendingCaretRef = useRef<number | null>(null);
	const prevFocusRef = useRef<HTMLElement | null>(null), mountedRef = useRef(true), composingRef = useRef(false), dragDepthRef = useRef(0);
	const clearComposeState = useCallback(() => {
		composingRef.current = false;
	}, []);
	const textRef = useRef(text), attachmentsRef = useRef(attachments), targetRef = useRef(target);
	const retryRef = useRef<QuickDispatchRetry | null>(null), dispatchRef = useRef<AbortController | null>(null), uploadCtrlsRef = useRef(new Map<string, AbortController>());
	useEffect(() => { textRef.current = text; }, [text]);
	useEffect(() => { attachmentsRef.current = attachments; }, [attachments]);
	useEffect(() => { targetRef.current = target; }, [target]);

	const abortAllUploads = useCallback(() => { for (const c of uploadCtrlsRef.current.values()) c.abort(); uploadCtrlsRef.current.clear(); }, []);
	const releaseOwnedPreviews = useCallback((list: readonly QuickDispatchAttachment[]) => { for (const a of list) if (a.previewUrl) revokeLocalBlobUrl(a.previewUrl); }, []);
	const clearRetry = useCallback(() => { retryRef.current = null; clearQuickDispatchRetry(store); }, [store]);
	const updateText = useCallback((next: string) => { if (textRef.current !== next) clearRetry(); textRef.current = next; setText(next); persistQuickSnapshot(next, attachmentsRef.current, targetRef.current); }, [clearRetry]);
	const commitAttachments = useCallback((updater: (prev: QuickDispatchAttachment[]) => QuickDispatchAttachment[]) => {
		const next = updater(attachmentsRef.current); attachmentsRef.current = next; setAttachments(next); persistQuickSnapshot(textRef.current, next, targetRef.current); return next;
	}, []);
	const selectTarget = (next?: QuickDispatchTarget) => { if (next && next.id !== target?.id) clearRetry(); targetRef.current = next; setTarget(next); persistQuickSnapshot(textRef.current, attachmentsRef.current, next); };
	const refAuto = useInlineRefAutocomplete({ value: text, onChange: updateText, textareaRef: inputRef, composingRef, issueId: target?.issueId ?? resolvedIssueId, store });

	useEffect(() => {
		mountedRef.current = true;
		const onUnload = () => { if (attachmentsRef.current.some((a) => a.uploading)) persistQuickSnapshot(textRef.current, attachmentsRef.current, targetRef.current, true); };
		const offReset = onWorkspaceDraftsReset(() => {
			abortAllUploads(); releaseOwnedPreviews(attachmentsRef.current);
			textRef.current = ""; attachmentsRef.current = []; targetRef.current = undefined; retryRef.current = null;
			setText(""); setAttachments([]); setTarget(undefined); setCropTarget(null); setError(null); setOpen(false);
		});
		window.addEventListener("beforeunload", onUnload); window.addEventListener("pagehide", onUnload);
		return () => { mountedRef.current = false; clearComposeState(); offReset(); window.removeEventListener("beforeunload", onUnload); window.removeEventListener("pagehide", onUnload); dispatchRef.current?.abort(); abortAllUploads(); releaseOwnedPreviews(attachmentsRef.current); };
	}, [abortAllUploads, clearComposeState, releaseOwnedPreviews]);

	const onRequest = useEffectEvent((req: { prefill?: string }) => {
		if (!open && hasModalBlockingCmdK(true)) return;
		onBeforeOpen?.();
		if (sending) return;
		setError(null);
		if (!open) {
			let curText = textRef.current, curAtts = attachmentsRef.current, curTarget = targetRef.current;
			if (req.prefill === undefined && !curText && curAtts.length === 0) {
				const st = readDraft(QD_DRAFT_KEY), sa = hydrateQuickAttachments(), sg = readQuickMeta().target;
				if (st || sa.length) { curText = st; curAtts = sa; curTarget = sg ?? curTarget; textRef.current = curText; attachmentsRef.current = curAtts; targetRef.current = curTarget; setText(curText); setAttachments(curAtts); }
			}
			const root = actors.find(isRootActor), hasDraft = req.prefill === undefined && Boolean(curText.trim() || curAtts.length);
			const list: QuickDispatchTarget[] = [{ id: "main", kind: "main", label: `主对话 · ${displayActorName(root?.name, root?.id) || ROOT_ACTOR_LABEL}` }];
			const actorCtxIssue = actorIssueId ? (actorIssue ?? (activeIssue?.id === actorIssueId ? activeIssue : null)) : (activeIssue ?? null);
			if (activeActor) list.push({ id: `actor:${activeActor.id}`, kind: "actor", actorId: activeActor.id, label: `当前会话 · ${describeActorContext(activeActor, actorCtxIssue).title}` });
			if (resolvedIssueId) {
				const issueTitle = (activeIssue?.id === resolvedIssueId ? activeIssue.title : actorIssue?.id === resolvedIssueId ? actorIssue.title : "").trim();
				list.push({ id: `issue:${resolvedIssueId}`, kind: "issue", issueId: resolvedIssueId, label: issueTitle || "当前工单" });
			}
			for (const issue of openIssues) if (!list.some((item) => item.id === `issue:${issue.id}`)) list.push({ id: `issue:${issue.id}`, kind: "issue", issueId: issue.id, label: issue.title ? `${issue.id} · ${issue.title}` : issue.id });
			if (hasDraft && curTarget) {
				const draftLabel = curTarget.kind === "issue" && curTarget.issueId ? `草稿原目标 · ${curTarget.issueId}` : curTarget.label.replace(/^当前/, "草稿原");
				const idx = list.findIndex((item) => item.id === curTarget.id);
				if (idx >= 0) list[idx] = { ...list[idx]!, label: draftLabel }; else list.push({ ...curTarget, label: draftLabel });
			}
			prevFocusRef.current = typeof document !== "undefined" && document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
			const contextualTarget = resolvedIssueId ? list.find((item) => item.id === `issue:${resolvedIssueId}`) : activeActor ? list.find((item) => item.id === `actor:${activeActor.id}`) : list[0];
			const nextTarget = (hasDraft && curTarget && list.find((item) => item.id === curTarget.id)) || contextualTarget;
			if (!hasDraft || nextTarget?.id !== curTarget?.id) clearRetry();
			targetRef.current = nextTarget; setTargets(list); setTarget(nextTarget);
		}
		if (req.prefill !== undefined) {
			if (req.prefill !== textRef.current || (!open && attachmentsRef.current.length)) clearRetry();
			textRef.current = req.prefill; setText(req.prefill);
			if (!open) { abortAllUploads(); releaseOwnedPreviews(attachmentsRef.current); attachmentsRef.current = []; setAttachments([]); persistQuickSnapshot(req.prefill, [], targetRef.current); }
			else persistQuickSnapshot(req.prefill, attachmentsRef.current, targetRef.current);
		}
		setOpen(true); setOpenSeq((n) => n + 1);
	});
	useEffect(() => (listenHostEvents ? subscribeQuickDispatchRequested(onRequest) : undefined), [listenHostEvents]);
	const lastExternalSeqRef = useRef(0);
	useEffect(() => { if (externalRequest && externalRequest.seq !== lastExternalSeqRef.current) { lastExternalSeqRef.current = externalRequest.seq; onRequest(externalRequest); } }, [externalRequest]);
	const focusInput = useCallback((moveEnd = false) => { const el = inputRef.current; if (!el) return; el.focus(); if (moveEnd) el.setSelectionRange?.(el.value.length, el.value.length); }, []);
	useEffect(() => {
		if (!open || cropTarget) return;
		focusInput(true);
		const onWake = () => { if (typeof document !== "undefined" && !document.hidden && (!document.activeElement || document.activeElement === document.body || document.activeElement === document.documentElement)) focusInput(false); };
		const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(onWake) : 0;
		window.addEventListener("focus", onWake); document.addEventListener("visibilitychange", onWake); window.addEventListener("paste", onWindowPaste);
		return () => { if (raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf); window.removeEventListener("focus", onWake); document.removeEventListener("visibilitychange", onWake); window.removeEventListener("paste", onWindowPaste); };
	}, [open, openSeq, cropTarget, focusInput]);
	const finishClose = useCallback(() => {
		clearComposeState(); dragDepthRef.current = 0; setIsDraggingFiles(false); setCropTarget(null); setOpen(false); setError(null);
		const prev = prevFocusRef.current; prevFocusRef.current = null;
		if (prev?.isConnected) prev.focus(); else document.querySelector<HTMLElement>('[data-chat-composer-bar] textarea, [data-pane="main"] button, [data-inbox-main-chat], [data-cmd-k]')?.focus();
	}, [clearComposeState]);
	const close = useCallback(() => { if (!sending) finishClose(); }, [finishClose, sending]);

	const startUploadFiles = useCallback((files: readonly File[], replaceId?: string) => {
		if (!files.length || sending) return;
		clearRetry(); setError(null);
		files.forEach((file, idx) => {
			const existing = idx === 0 && replaceId ? attachmentsRef.current.find((a) => a.id === replaceId) : undefined;
			const id = existing?.id || (idx === 0 && replaceId) || `qatt-${Date.now()}-${++attachSeq}`;
			uploadCtrlsRef.current.get(id)?.abort();
			const ctrl = new AbortController(); uploadCtrlsRef.current.set(id, ctrl);
			const image = isModelImageFile(file), name = file.name || (image ? "image.png" : "file"), kind: "image" | "file" = image ? "image" : "file";
			const reusing = Boolean(existing && existing.file === file && existing.previewUrl);
			if (existing?.previewUrl && !reusing) revokeLocalBlobUrl(existing.previewUrl);
			const previewUrl = reusing ? existing!.previewUrl : (image ? createLocalBlobUrl(file) ?? undefined : undefined);
			const entry: QuickDispatchAttachment = { id, kind, name, url: "", ...(file.type ? { mime: file.type } : {}), size: file.size, ...(previewUrl ? { previewUrl } : {}), uploading: true, file };
			commitAttachments((prev) => (prev.some((a) => a.id === id) ? prev.map((a) => (a.id === id ? entry : a)) : [...prev, entry]));
			void withComposerUploadSlot(ctrl.signal, async () => {
				const up = await uploadComposerFile(file, fetchImpl, ctrl.signal);
				if (uploadCtrlsRef.current.get(id) === ctrl) uploadCtrlsRef.current.delete(id);
				if (!mountedRef.current || ctrl.signal.aborted) { if (previewUrl) revokeLocalBlobUrl(previewUrl); return; }
				if (image && previewUrl && up.url) registerLocalBlob(up.url, previewUrl);
				if (image && up.url) registerCropSource(up.url, { localBlobUrl: previewUrl ?? null, file });
				const next = commitAttachments((prev) => prev.map((a) => (a.id === id ? { id, ...up, ...(file.type ? { mime: file.type } : {}), size: file.size } : a)));
				if (!next.some((a) => a.error)) setError(null);
			}, image ? "image" : "file").catch((err) => {
				if (uploadCtrlsRef.current.get(id) === ctrl) uploadCtrlsRef.current.delete(id);
				if (!mountedRef.current || ctrl.signal.aborted) return;
				const msg = errorMessage(err, "附件上传失败");
				commitAttachments((prev) => prev.map((a) => (a.id === id ? { ...a, uploading: false, error: msg, file, reselect: undefined } : a)));
				setError(msg);
			});
		});
	}, [clearRetry, commitAttachments, fetchImpl, sending]);

	useLayoutEffect(() => {
		const caret = pendingCaretRef.current, el = inputRef.current;
		if (caret !== null && el) { pendingCaretRef.current = null; const p = Math.min(caret, el.value.length); el.setSelectionRange?.(p, p); }
	}, [text]);
	const applyQuickPaste = useEffectEvent((dt: DataTransfer | null, fromInput: boolean): boolean => {
		if (sending) return false;
		const files = extractClipboardUploadFiles(dt);
		if (!files.length) return false;
		startUploadFiles(files); refAuto.dismiss();
		const el = inputRef.current, focused = fromInput || (typeof document !== "undefined" && document.activeElement === el);
		const inserted = insertPastedPlainText(dt, textRef.current, el, focused);
		if (inserted) { pendingCaretRef.current = inserted.caret; updateText(inserted.value); }
		if (!focused) focusInput(!inserted);
		return true;
	});
	const onWindowPaste = useEffectEvent((e: globalThis.ClipboardEvent) => {
		const el = inputRef.current, targetEl = toDomElement(e.target);
		if (e.defaultPrevented || (el && (e.target === el || (targetEl && el.contains(targetEl)))) || isOtherEditablePasteTarget(e.target, el)) return;
		if (applyQuickPaste(e.clipboardData, false)) e.preventDefault();
	});
	const handlePaste = async (e: ClipboardEvent<HTMLTextAreaElement>) => {
		if (applyQuickPaste(e.clipboardData, true)) return e.preventDefault();
		if (sending) return;
		const { currentTarget } = e, target = targetRef.current;
		const file = await readPastedPng(e);
		if (file && inputRef.current === currentTarget && target === targetRef.current && !currentTarget.disabled) startUploadFiles([file]);
	};
	const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => { const files = Array.from(e.target.files ?? []), replaceId = replaceFailedIdRef.current; replaceFailedIdRef.current = null; e.target.value = ""; if (files.length) startUploadFiles(files, replaceId ?? undefined); };
	const handleDragEnter = (e: DragEvent<HTMLDivElement>) => { if (sending || !hasDraggedFiles(e.dataTransfer)) return; e.preventDefault(); dragDepthRef.current += 1; if (!isDraggingFiles) setIsDraggingFiles(true); };
	const handleDragOver = (e: DragEvent<HTMLDivElement>) => { if (sending || !hasDraggedFiles(e.dataTransfer)) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; if (!isDraggingFiles) setIsDraggingFiles(true); };
	const handleDragLeave = (e: DragEvent<HTMLDivElement>) => { if (dragDepthRef.current === 0) return; e.preventDefault(); if ((dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)) === 0) setIsDraggingFiles(false); };
	const handleDrop = (e: DragEvent<HTMLDivElement>) => {
		if (sending) return;
		const files = extractDataTransferFiles(e.dataTransfer), dragging = dragDepthRef.current > 0 || isDraggingFiles || files.length > 0 || hasDraggedFiles(e.dataTransfer);
		dragDepthRef.current = 0; if (isDraggingFiles) setIsDraggingFiles(false);
		if (dragging) { e.preventDefault(); if (files.length) startUploadFiles(files); }
	};

	const removeAttachment = (attId: string) => {
		uploadCtrlsRef.current.get(attId)?.abort(); uploadCtrlsRef.current.delete(attId); clearRetry();
		const removed = attachmentsRef.current.find((a) => a.id === attId), next = commitAttachments((prev) => prev.filter((a) => a.id !== attId));
		if (removed?.previewUrl) revokeLocalBlobUrl(removed.previewUrl);
		if (removed?.url) {
			const origin = lookupCropOrigin(removed.url); removeDraftAttachment(QD_ATT_KEY, attId);
			if (!isUrlReferenced(next, removed.url)) { evictLocalBlob(removed.url); clearCropOrigin(removed.url); }
			if (origin?.originalUrl && origin.originalUrl !== removed.url && !isUrlReferenced(next, origin.originalUrl)) evictLocalBlob(origin.originalUrl);
		}
		if (!next.some((a) => a.error)) setError(null);
	};

	const handleCropReplace = async (targetAtt: QuickDispatchAttachment, file: File, asCopy: boolean) => {
		const localBlobUrl = createLocalBlobUrl(file);
		try {
			const uploaded = await uploadComposerFile(file, fetchImpl);
			if (!mountedRef.current) { revokeLocalBlobUrl(localBlobUrl); return; }
			const prevOrigin = lookupCropOrigin(targetAtt.url), cropTag = readCropResultTag(file);
			const rootOrigin: CropOriginRecord = {
				originalUrl: prevOrigin?.originalUrl ?? targetAtt.url, originalName: prevOrigin?.originalName ?? targetAtt.name,
				...((prevOrigin?.originalMime ?? targetAtt.mime) ? { originalMime: prevOrigin?.originalMime ?? targetAtt.mime } : {}),
				...((prevOrigin?.originalSize ?? targetAtt.size) !== undefined ? { originalSize: prevOrigin?.originalSize ?? targetAtt.size } : {}),
				...(cropTag && cropTag.mode !== "restore" ? { cropRect: cropTag.cropRect } : {}),
			};
			if (localBlobUrl && uploaded.url) registerLocalBlob(uploaded.url, localBlobUrl);
			if (uploaded.url && uploaded.url !== rootOrigin.originalUrl) recordCropOrigin(uploaded.url, rootOrigin, { localBlobUrl, originalFile: lookupCropSourceFile(rootOrigin.originalUrl) });
			registerCropSource(uploaded.url, { localBlobUrl }); clearRetry();
			const next = commitAttachments((prev) => (asCopy
				? [...prev, { id: `qatt-${Date.now()}-${++attachSeq}`, ...uploaded, ...(file.type ? { mime: file.type } : {}), size: file.size }]
				: prev.map((a) => (a.id === targetAtt.id ? { id: targetAtt.id, ...uploaded, ...(file.type ? { mime: file.type } : {}), size: file.size } : a))));
			if (!asCopy && targetAtt.url !== uploaded.url && targetAtt.url !== rootOrigin.originalUrl && !isUrlReferenced(next, targetAtt.url)) { evictLocalBlob(targetAtt.url); clearCropOrigin(targetAtt.url); }
		} catch (err) { revokeLocalBlobUrl(localBlobUrl); throw err; }
	};
	const handleCropRestore = (targetAtt: QuickDispatchAttachment) => {
		const origin = lookupCropOrigin(targetAtt.url);
		if (!origin) return;
		clearRetry();
		const next = commitAttachments((prev) => prev.map((a) => (a.id === targetAtt.id ? { id: targetAtt.id, kind: "image" as const, name: origin.originalName, url: origin.originalUrl, ...(origin.originalMime ? { mime: origin.originalMime } : {}), ...(origin.originalSize !== undefined ? { size: origin.originalSize } : {}) } : a)));
		if (targetAtt.url !== origin.originalUrl && !isUrlReferenced(next, targetAtt.url)) { evictLocalBlob(targetAtt.url); clearCropOrigin(targetAtt.url); }
		registerManagedCropUrl(origin.originalUrl);
	};

	const submit = useCallback(async () => {
		const hasUploading = attachments.some((a) => a.uploading), hasFailed = attachments.some((a) => Boolean(a.error));
		const readyAtts = attachments.filter((a) => !a.uploading && !a.error && Boolean(a.url));
		const trimmed = [text.trim(), formatAttachmentsMarkdown(readyAtts)].filter(Boolean).join("\n\n");
		if (!target || !trimmed || hasUploading || hasFailed || sending || dispatchRef.current) return;
		setSending(true); setError(null);
		const outcome = await dispatchQuickMessage({ target, text: trimmed, rawSecretText: text.trim(), attachments: readyAtts, reused: retryRef.current, store, fetchImpl, onController: (c) => { dispatchRef.current = c; } });
		if (mountedRef.current) setSending(false);
		if (outcome.ok) {
			retryRef.current = null;
			if (mountedRef.current) { releaseOwnedPreviews(attachments); textRef.current = ""; attachmentsRef.current = []; setText(""); setAttachments([]); persistQuickSnapshot("", [], undefined); finishClose(); }
		} else { if (outcome.retry) retryRef.current = outcome.retry; if (mountedRef.current) setError(outcome.message); }
	}, [attachments, fetchImpl, finishClose, releaseOwnedPreviews, sending, store, target, text]);

	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (composingRef.current || isImeComposing(e) || refAuto.onKeyDown(e)) return;
		const shouldSend = sendShortcut === "enter" ? !e.shiftKey && !e.altKey : e.metaKey || e.ctrlKey;
		if (e.key === "Enter" && shouldSend) { e.preventDefault(); if (!e.repeat) void submit(); }
		else if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); close(); }
	};
	if (!open || !target) return null;
	const sendKey = sendShortcut === "enter" ? "Enter" : `${modKeyLabel()}Enter`, newlineKey = sendShortcut === "enter" ? "Shift+Enter" : "Enter";
	const failedAtts = attachments.filter((a) => Boolean(a.error)), hasUploading = attachments.some((a) => a.uploading), hasFailed = failedAtts.length > 0;
	const canSubmit = (Boolean(text.trim()) || attachments.some((a) => !a.uploading && !a.error && Boolean(a.url))) && !hasUploading && !hasFailed && !sending;
	const displayError = hasFailed ? "还有未上传成功的附件，请点击重试或移除后再发送" : error;
	const targetIdx = Math.max(0, targets.findIndex((t) => t.id === target.id)), cropTargetOrigin = cropTarget?.url ? lookupCropOrigin(cropTarget.url) : null;
	return <>
		<Dialog open={open} dismissible={!sending} onClose={close} align="top" dialogRoleAttr="quick-dispatch" title="快速派发" description={`${sendKey} 发送 · ${newlineKey} 换行 · Esc 关闭`} className="[--container-dialog:32rem]"
			footer={<>
				<Button size="sm" variant="ghost" disabled={sending} data-quick-dispatch-attach="" aria-label="添加图片或文件" title="添加图片或文件" onClick={() => { replaceFailedIdRef.current = null; fileInputRef.current?.click(); }} className="mr-auto"><Paperclip className="size-3.5" aria-hidden="true" /><span>添加图片或文件</span></Button>
				<Button size="sm" variant="ghost" disabled={sending} onClick={close}>取消</Button>
				<Button size="sm" variant="primary" data-quick-dispatch-submit="" title={hasFailed ? "还有未上传成功的附件，请点击重试或移除后再发送" : `派发（${sendKey}）`} disabled={!canSubmit} loading={sending} onClick={() => void submit()}><Send className="size-3.5" aria-hidden="true" /><span>派发</span></Button>
			</>}>
			<div data-quick-dispatch="" data-quick-dispatch-dragging={isDraggingFiles ? "" : undefined} onDragEnter={handleDragEnter} onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop} className={`relative space-y-3 rounded-sm transition-shadow ${isDraggingFiles ? "ring-2 ring-accent/35" : ""}`}>
				<input ref={fileInputRef} type="file" multiple data-quick-dispatch-file-input="" onChange={handleFileChange} className="hidden" />
				{isDraggingFiles && <div data-quick-dispatch-drop-hint="" className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-sm bg-input-surface/90 text-caption font-medium text-accent">松开以上传图片或文件（单个最大 {QD_UPLOAD_LIMIT}）</div>}
				<div
					role="radiogroup"
					aria-label="派发目标"
					data-touch-compact=""
					onKeyDown={(e) => {
						if (sending) return;
						const next = nextFocusIndex(e.nativeEvent, targetIdx, targets.length, "both");
						if (next >= 0) {
							selectTarget(targets[next]);
							e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
						}
					}}
					className="max-h-28 overflow-y-auto overscroll-contain flex flex-wrap items-center gap-1.5 text-caption text-muted"
				>
					<span>发送给</span>
					{targets.map((item) => <button key={item.id} type="button" role="radio" tabIndex={item.id === target.id ? 0 : -1} aria-checked={item.id === target.id} disabled={sending} data-quick-dispatch-target={item.id} onClick={(e) => { if (sending) return; selectTarget(item); if (e.detail > 0) focusInput(false); }}
						className={`inline-flex h-6 items-center rounded-pill border px-2.5 text-caption font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${item.id === target.id ? "border-transparent bg-selected text-ink" : "border-card-edge bg-well text-muted hover:bg-hover hover:text-ink"}`}>{item.label}</button>)}
				</div>
				{attachments.length > 0 && <div data-quick-dispatch-attachments="" className="flex flex-wrap items-center gap-1.5">
					{attachments.map((att) => {
						const imgSrc = att.kind === "image" ? (att.previewUrl || (att.url ? resolveApiPathUrl(resolveLocalBlobUrl(att.url)) : "")) : "";
						const canCrop = Boolean(att.kind === "image" && att.url && !att.uploading && !att.error), isFailed = Boolean(att.error);
						return <span key={att.id} data-quick-dispatch-attachment={att.id} data-quick-dispatch-attachment-status={isFailed ? "failed" : att.uploading ? "uploading" : "ready"} title={att.error || att.name}
							className={`inline-flex h-7 items-center gap-1 rounded-pill border pl-2 pr-1 text-caption ${isFailed ? "max-w-full border-danger-edge bg-danger-surface text-danger-ink" : "max-w-[240px] border-rule bg-well text-ink-2"}`}>
							{canCrop && imgSrc ? (
								<button
									type="button"
									disabled={sending}
									data-quick-dispatch-crop={att.id}
									aria-label={`裁剪图片 ${att.name}`}
									title="点击裁剪图片"
									onClick={() => setCropTarget(att)}
									className="inline-flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-sm ring-1 ring-rule transition-shadow hover:ring-accent"
								>
									<img src={imgSrc} alt={att.name} data-quick-dispatch-attachment-preview="" className="size-full object-cover" />
								</button>
							)
								: imgSrc ? <img src={imgSrc} alt={att.name} data-quick-dispatch-attachment-preview="" className={`size-5 shrink-0 rounded-sm object-cover ${att.uploading ? "opacity-70" : ""}`} />
								: att.uploading ? <Loader2 className="size-3 shrink-0 animate-spin text-muted" aria-hidden="true" />
								: <Paperclip className={`size-3 shrink-0 ${isFailed ? "text-danger-ink" : "text-muted"}`} aria-hidden="true" />}
							<span className="truncate">{att.name}</span>
							{isFailed && <><span data-quick-dispatch-attachment-error="">上传失败</span><button type="button" disabled={sending} data-quick-dispatch-retry-attachment={att.id} aria-label={att.reselect ? `重新选择附件 ${att.name}` : "重试"}
								onClick={() => { if (att.file) startUploadFiles([att.file], att.id); else { replaceFailedIdRef.current = att.id; fileInputRef.current?.click(); } }}
								className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded-pill border border-danger-edge bg-sheet px-1.5 text-[11px] font-medium text-danger-ink transition-colors hover:bg-hover"><RotateCcw className="size-2.5" aria-hidden="true" /><span>{att.reselect ? "重新选择" : "重试"}</span></button></>}
							<button type="button" disabled={sending} aria-label="移除附件" data-quick-dispatch-remove-attachment={att.id} onClick={() => removeAttachment(att.id)} className="inline-flex size-6 shrink-0 items-center justify-center rounded-pill text-muted hover:text-ink"><X className="size-3" aria-hidden="true" /></button>
						</span>;
					})}
				</div>}
				<InlineRefMenu inline items={refAuto.items} activeIndex={refAuto.activeIndex} listId={refAuto.listId} onSelect={refAuto.selectIndex} />
				<textarea
					{...refAuto.inputProps}
					ref={inputRef}
					rows={3}
					value={text}
					disabled={sending}
					onChange={(e) => {
						pendingCaretRef.current = null;
						updateText(e.target.value);
						refAuto.sync(e.currentTarget);
					}}
					onSelect={(e) => refAuto.sync(e.currentTarget)}
					onKeyUp={(e) => refAuto.sync(e.currentTarget)}
					onClick={(e) => {
						pendingCaretRef.current = null;
						refAuto.sync(e.currentTarget);
					}}
					onPaste={handlePaste}
					onCompositionStart={() => {
						composingRef.current = true;
					}}
					onCompositionEnd={(e) => {
						composingRef.current = false;
						refAuto.sync(e.currentTarget);
					}}
					onBlur={() => {
						clearComposeState();
						refAuto.dismiss();
					}}
					onKeyDown={onKeyDown}
					aria-label="要派发的任务"
					data-quick-dispatch-input=""
					placeholder="让 Leaf Agent 做点什么（可粘贴、选择或拖拽截图/文件，输入 # / @ 引用工单与交付物）…" className="w-full resize-none rounded-sm border border-input-edge bg-input-surface px-3 py-2 text-meta text-ink placeholder:text-placeholder focus:border-input-focus focus:outline-none focus:ring-3 focus:ring-accent/15" />
				{displayError && <p role="alert" data-quick-dispatch-error="" className="text-caption text-danger">{displayError}</p>}
			</div>
		</Dialog>
		{cropTarget && cropTarget.url && (
			<Suspense fallback={null}>
				<ImageCropDialog
					open
					src={resolveApiPathUrl(resolveLocalBlobUrl(cropTarget.url))}
					name={cropTarget.name}
					mime={cropTarget.mime}
					onClose={() => setCropTarget(null)}
					onConfirm={(file) => handleCropReplace(cropTarget, file, false)}
					onConfirmAsCopy={(file) => handleCropReplace(cropTarget, file, true)}
					onRestoreOriginal={cropTargetOrigin ? () => handleCropRestore(cropTarget) : undefined}
				/>
			</Suspense>
		)}
	</>;
}

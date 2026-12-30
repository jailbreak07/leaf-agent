import { readCreateMeta, writeCreateMeta, type PersistedCreateFailed } from "./create-issue-meta.ts";
import { isRootActor } from "@/core/state/actor-label.ts";
import {
	clearCropOrigin, lookupCropOrigin, lookupCropSourceFile, readCropResultTag, recordCropOrigin, registerCropSource,
	registerManagedCropUrl, type CropOriginRecord,
} from "@/core/state/crop-origin.ts";
import {
	appendDraftAttachments, clearDraftAttachments, onWorkspaceDraftsReset, readDraftAttachments,
	removeDraftAttachment,
} from "@/core/state/draft-attachments.ts";
import { DRAFT_PREFIX, clearDraft, readDraft, subscribeDraft, writeDraft } from "@/core/state/drafts.ts";
import {
	createLocalBlobUrl, evictLocalBlob, registerLocalBlob, resolveLocalBlobUrl, revokeLocalBlobUrl,
} from "@/core/state/local-blob-cache.ts";
import { cx, errorMessage, isImeComposing, nextFocusIndex, resolveApiPathUrl } from "@/core/state/utils.ts";
import { useInlineRefAutocomplete } from "@/data/inline-ref-autocomplete.ts";
import { createIssue, submitIssueAction } from "@/data/issue-approval.ts";
import { useActiveRuntimeConfigured } from "@/data/runtime-config.ts";
import { syncStore, useSyncSlice, type SyncStore } from "@/data/sync-store.ts";
import {
	extractClipboardUploadFiles, extractDataTransferFiles, formatAttachmentsMarkdown, hasDraggedFiles, isModelImageFile, readPastedPng,
	uploadComposerFile, withComposerUploadSlot,
} from "@/data/upload-attachment.ts";
import { markHintDone } from "@/ui/ContextualHint.tsx";
import { InlineRefMenu } from "@/ui/feedback/InlineRefMenu.tsx";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";
import { Button } from "@/ui/primitives/Button.tsx";
import { Dialog } from "@/ui/primitives/Dialog.tsx";
import { PriorityIcon } from "@/ui/primitives/PriorityIcon.tsx";
import { Loader2, Paperclip, RotateCcw, X } from "lucide-react";
import {
	Suspense, useCallback, useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent,
} from "react";

type CreateIssueAttachment = {
	id: string; kind: "image" | "file"; name: string; url: string; mime?: string; size?: number; previewUrl?: string;
	uploading?: boolean; error?: string; file?: File; reselect?: boolean;
};
const ImageCropDialog = lazyWithReload(() =>
	import("@/ui/feedback/ImageCropDialog.tsx").then((m) => ({ default: m.ImageCropDialog })),
);
const KB_TITLE_KEY = `${DRAFT_PREFIX}kanban-create-title`,
	KB_BODY_KEY = `${DRAFT_PREFIX}kanban-create-body`;
const KB_ATT_KEY = "kanban-create",
	KB_UPLOAD_LIMIT = "25 MB";
let createAttachSeq = 0;

function hydrateCreateAttachments(): CreateIssueAttachment[] {
	const uploaded = readDraftAttachments(KB_ATT_KEY).map((a): CreateIssueAttachment => {
		if (a.kind === "image" && a.url) registerManagedCropUrl(a.url);
		return { ...a };
	});
	const seen = new Set(uploaded.map((a) => a.id));
	const failed = (readCreateMeta().failedUploads ?? [])
		.filter((f) => !seen.has(f.id))
		.map(
			(f): CreateIssueAttachment => ({
				id: f.id, kind: f.kind, name: f.name, url: "",
				...(f.mime ? { mime: f.mime } : {}),
				...(f.size !== undefined ? { size: f.size } : {}), error: f.error, reselect: true,
			}),
		);
	return [...uploaded, ...failed];
}
function persistCreateSnapshot(
	title: string, priority: number, body: string, atts: readonly CreateIssueAttachment[],
	markInterrupted = false,
): void {
	const ready = atts
		.filter((a) => !a.uploading && !a.error && Boolean(a.url))
		.map((a) => ({
			id: a.id, kind: a.kind, name: a.name, url: a.url,
			...(a.mime ? { mime: a.mime } : {}),
			...(a.size !== undefined ? { size: a.size } : {}),
		}));
	const failed: PersistedCreateFailed[] = atts
		.filter((a) => Boolean(a.error) || (markInterrupted && a.uploading))
		.map((a) => ({
			id: a.id, kind: a.kind, name: a.name,
			...(a.mime ? { mime: a.mime } : {}),
			...(a.size !== undefined ? { size: a.size } : {}), error: a.error || "上传因页面刷新中断",
		}));
	if (!title && !body && priority === 2 && !ready.length && !failed.length && !atts.some((a) => a.uploading)) {
		clearDraft(KB_TITLE_KEY);
		clearDraft(KB_BODY_KEY);
		clearDraftAttachments(KB_ATT_KEY);
		writeCreateMeta({});
		return;
	}
	if (title) writeDraft(KB_TITLE_KEY, title);
	else clearDraft(KB_TITLE_KEY);
	if (body) writeDraft(KB_BODY_KEY, body);
	else clearDraft(KB_BODY_KEY);
	clearDraftAttachments(KB_ATT_KEY);
	if (ready.length) appendDraftAttachments(KB_ATT_KEY, ready);
	writeCreateMeta({ priority, ...(failed.length ? { failedUploads: failed } : {}) });
}
function stripAttachmentMarkdown(body: string, url: string): string {
	if (!url || !body.includes(url)) return body;
	const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return body
		.replace(new RegExp(`\\n?!?\\[[^\\]\\n]*\\]\\(${escaped}\\)\\n?`, "g"), (m) =>
			m.startsWith("\n") && m.endsWith("\n") ? "\n" : "",
		)
		.trim();
}
const isCreateUrlReferenced = (list: readonly CreateIssueAttachment[], url: string) =>
	list.some((a) => a.url === url || (a.url && lookupCropOrigin(a.url)?.originalUrl === url));

const PRIORITY_OPTIONS = [0, 1, 2, 3] as const;

export function CreateIssueDialog({
	open: createOpen, setOpen: setCreateOpen, onOpenSetup,
	store = syncStore, fetchImpl, onCreated,
}: {
	open: boolean; setOpen: (open: boolean) => void; store?: SyncStore; fetchImpl?: typeof fetch;
	onCreated?: (id: string) => void; onOpenSetup?: () => void;
}) {
	const configured = useActiveRuntimeConfigured();
	const onboardingDone = useSyncSlice(s => s.onboardingDone, Object.is, store);
	const canDispatch = configured ?? onboardingDone === true;
	const [creating, setCreating] = useState(false),
		[createError, setCreateError] = useState("");
	const [newTitle, setNewTitle] = useState(() => readDraft(KB_TITLE_KEY)),
		[newPriority, setNewPriority] = useState(() => readCreateMeta().priority ?? 2);
	const [newBody, setNewBody] = useState(() => readDraft(KB_BODY_KEY)),
		[attachments, setAttachments] = useState<CreateIssueAttachment[]>(() => hydrateCreateAttachments());
	const [isDraggingFiles, setIsDraggingFiles] = useState(false),
		[cropTarget, setCropTarget] = useState<CreateIssueAttachment | null>(null);
	const titleInputRef = useRef<HTMLInputElement>(null),
		bodyInputRef = useRef<HTMLTextAreaElement>(null);
	const composingRef = useRef(false),
		fileDragDepthRef = useRef(0),
		mountedRef = useRef(true);
	const clearComposeState = useCallback(() => { composingRef.current = false; }, []);
	const startComposition = () => { composingRef.current = true; };
	const fileInputRef = useRef<HTMLInputElement>(null),
		replaceFailedIdRef = useRef<string | null>(null);
	const titleRef = useRef(newTitle),
		priorityRef = useRef(newPriority),
		bodyRef = useRef(newBody),
		attachmentsRef = useRef(attachments);
	const createAttempt = useRef<{ input: string; id: string } | null>(null);
	const uploadCtrlsRef = useRef(new Map<string, AbortController>());
	useEffect(() => {
		titleRef.current = newTitle; priorityRef.current = newPriority; bodyRef.current = newBody;
		attachmentsRef.current = attachments;
	}, [newTitle, newPriority, newBody, attachments]);

	const abortAllUploads = useCallback(() => {
		for (const c of uploadCtrlsRef.current.values()) c.abort();
		uploadCtrlsRef.current.clear();
	}, []);
	const releaseOwnedPreviews = useCallback((list: readonly CreateIssueAttachment[]) => {
		for (const a of list) if (a.previewUrl) revokeLocalBlobUrl(a.previewUrl);
	}, []);
	const updateCreateTitle = useCallback((next: string) => {
		titleRef.current = next; setNewTitle(next);
		persistCreateSnapshot(next, priorityRef.current, bodyRef.current, attachmentsRef.current);
	}, []);
	const updateCreatePriority = useCallback((next: number) => {
		priorityRef.current = next; setNewPriority(next);
		persistCreateSnapshot(titleRef.current, next, bodyRef.current, attachmentsRef.current);
	}, []);
	const updateCreateBody = useCallback((next: string | ((prev: string) => string)) => {
		const resolved = typeof next === "function" ? next(bodyRef.current) : next; bodyRef.current = resolved;
		setNewBody(resolved);
		persistCreateSnapshot(titleRef.current, priorityRef.current, resolved, attachmentsRef.current);
	}, []);
	const commitAttachments = useCallback((updater: (prev: CreateIssueAttachment[]) => CreateIssueAttachment[]) => {
		const next = updater(attachmentsRef.current); attachmentsRef.current = next; setAttachments(next);
		persistCreateSnapshot(titleRef.current, priorityRef.current, bodyRef.current, next);
		return next;
	}, []);
	const clearCreateDraft = useCallback(() => {
		createAttempt.current = null;
		abortAllUploads();
		releaseOwnedPreviews(attachmentsRef.current); titleRef.current = ""; priorityRef.current = 2; bodyRef.current = "";
		attachmentsRef.current = []; setNewTitle(""); setNewPriority(2); setNewBody(""); setAttachments([]);
		setCropTarget(null); setCreateError("");
		persistCreateSnapshot("", 2, "", []);
	}, [abortAllUploads, releaseOwnedPreviews]);

	useEffect(() => {
		mountedRef.current = true;
		const onUnload = () => {
			if (attachmentsRef.current.some((a) => a.uploading))
				persistCreateSnapshot(titleRef.current, priorityRef.current, bodyRef.current, attachmentsRef.current, true);
		};
		const offReset = onWorkspaceDraftsReset(() => { clearCreateDraft(); setCreateOpen(false); });
		window.addEventListener("beforeunload", onUnload);
		window.addEventListener("pagehide", onUnload);
		return () => {
			mountedRef.current = false;
			offReset();
			clearComposeState();
			window.removeEventListener("beforeunload", onUnload);
			window.removeEventListener("pagehide", onUnload);
			abortAllUploads();
			releaseOwnedPreviews(attachmentsRef.current);
		};
	}, [abortAllUploads, clearComposeState, clearCreateDraft, releaseOwnedPreviews]);

	useEffect(() => {
		// A submit in another tab also clears the saved priority and attachments.
		// Keep local uploads and previews when the peer only edits the text.
		const reconcileClear = () => {
			if (titleRef.current || bodyRef.current) return;
			const meta = readCreateMeta();
			priorityRef.current = meta.priority ?? 2; setNewPriority(priorityRef.current);
			if (meta.failedUploads?.length || readDraftAttachments(KB_ATT_KEY).length) return;
			const removed = attachmentsRef.current.filter(a => !a.uploading && !a.file);
			if (!removed.length) return;
			releaseOwnedPreviews(removed);
			attachmentsRef.current = attachmentsRef.current.filter(a => !removed.includes(a));
			setAttachments(attachmentsRef.current); setCropTarget(null);
		};
		const syncTitle = (next: string) => {
			if (!mountedRef.current || next === titleRef.current) return;
			titleRef.current = next; setNewTitle(next);
			if (!next) { createAttempt.current = null; reconcileClear(); }
		};
		const syncBody = (next: string) => {
			if (!mountedRef.current || next === bodyRef.current) return;
			bodyRef.current = next; setNewBody(next);
			if (!next) reconcileClear();
		};
		const offTitle = subscribeDraft(KB_TITLE_KEY, syncTitle);
		const offBody = subscribeDraft(KB_BODY_KEY, syncBody);
		return () => { offTitle(); offBody(); };
	}, [releaseOwnedPreviews]);

	const bodyRefAuto = useInlineRefAutocomplete({
		value: newBody, onChange: updateCreateBody, textareaRef: bodyInputRef, composingRef, store,
	});
	useEffect(() => {
		if (createOpen && !cropTarget) titleInputRef.current?.focus({ preventScroll: true });
	}, [createOpen, cropTarget]);
	useEffect(() => {
		if (!createOpen) return;
		if (!titleRef.current && !bodyRef.current && attachmentsRef.current.length === 0 && priorityRef.current === 2) {
			const savedTitle = readDraft(KB_TITLE_KEY),
				savedBody = readDraft(KB_BODY_KEY);
			const savedAtts = hydrateCreateAttachments(),
				savedPriority = readCreateMeta().priority ?? 2;
			if (savedTitle || savedBody || savedAtts.length > 0 || savedPriority !== 2) {
				titleRef.current = savedTitle; priorityRef.current = savedPriority; bodyRef.current = savedBody;
				attachmentsRef.current = savedAtts; setNewTitle(savedTitle); setNewPriority(savedPriority); setNewBody(savedBody);
				setAttachments(savedAtts);
			}
		}
	}, [createOpen]);
	const closeCreate = () => {
		clearComposeState(); fileDragDepthRef.current = 0; setIsDraggingFiles(false); setCropTarget(null);
		setCreateOpen(false); setCreateError("");
	};
	const startUploadFiles = useCallback(
		(files: readonly File[], opts: { replaceId?: string; insertRange?: { start: number; end: number } } = {}) => {
			if (!files.length || creating) return;
			setCreateError("");
			const { replaceId, insertRange } = opts;
			const entries = files.map((file, idx) => {
				const existing = idx === 0 && replaceId ? attachmentsRef.current.find((a) => a.id === replaceId) : undefined;
				const id = existing?.id || (idx === 0 && replaceId) || `kbatt-${Date.now()}-${++createAttachSeq}`;
				uploadCtrlsRef.current.get(id)?.abort();
				const ctrl = new AbortController();
				uploadCtrlsRef.current.set(id, ctrl);
				const image = isModelImageFile(file),
					name = file.name || (image ? "image.png" : "file"), kind: "image" | "file" = image ? "image" : "file";
				const reusing = Boolean(existing && existing.file === file && existing.previewUrl);
				if (existing?.previewUrl && !reusing) revokeLocalBlobUrl(existing.previewUrl);
				const previewUrl = reusing ? existing!.previewUrl : image ? (createLocalBlobUrl(file) ?? undefined) : undefined;
				const entry: CreateIssueAttachment = {
					id, kind, name, url: "",
					...(file.type ? { mime: file.type } : {}), size: file.size,
					...(previewUrl ? { previewUrl } : {}), uploading: true, file,
				};
				return { id, file, ctrl, image, previewUrl, entry };
			});
			commitAttachments((prev) => {
				let next = [...prev];
				for (const { id, entry } of entries)
					next = next.some((a) => a.id === id) ? next.map((a) => (a.id === id ? entry : a)) : [...next, entry];
				return next;
			});
			void Promise.all(
				entries.map(({ id, file, ctrl, image, previewUrl }) =>
					(async () => {
						let uploaded: Awaited<ReturnType<typeof uploadComposerFile>> | undefined;
						await withComposerUploadSlot(ctrl.signal, async () => {
							const up = await uploadComposerFile(file, fetchImpl, ctrl.signal);
							uploaded = up;
							if (uploadCtrlsRef.current.get(id) === ctrl) uploadCtrlsRef.current.delete(id);
							if (!mountedRef.current || ctrl.signal.aborted) {
								uploaded = undefined;
								if (previewUrl) revokeLocalBlobUrl(previewUrl);
								return;
							}
							if (image && previewUrl && up.url) registerLocalBlob(up.url, previewUrl);
							if (image && up.url) registerCropSource(up.url, { localBlobUrl: previewUrl ?? null, file });
							const next = commitAttachments((prev) =>
								prev.map((a) =>
									a.id === id ? { id, ...up, ...(file.type ? { mime: file.type } : {}), size: file.size } : a,
								),
							);
							if (!next.some((a) => a.error)) setCreateError("");
						}, image ? "image" : "file");
						return uploaded;
					})()
						.catch((err) => {
							if (uploadCtrlsRef.current.get(id) === ctrl) uploadCtrlsRef.current.delete(id);
							if (!mountedRef.current || ctrl.signal.aborted) return null;
							const msg = errorMessage(err, insertRange ? "粘贴附件上传失败" : "附件上传失败");
							commitAttachments((prev) =>
								prev.map((a) => (a.id === id ? { ...a, uploading: false, error: msg, file, reselect: undefined } : a)),
							); setCreateError(msg);
							return null;
						}),
				),
			).then((results) => {
				if (!insertRange || !mountedRef.current) return;
				const md = formatAttachmentsMarkdown(results.filter((r): r is NonNullable<typeof r> => r !== null));
				if (!md) return;
				updateCreateBody((prev) => {
					const s = Math.min(insertRange.start, prev.length),
						ePos = Math.min(Math.max(s, insertRange.end), prev.length);
					const b = prev.slice(0, s),
						a = prev.slice(ePos);
					return `${b}${b && !b.endsWith("\n") ? "\n" : ""}${md}${a && !a.startsWith("\n") ? "\n" : ""}${a}`;
				});
			});
		},
		[commitAttachments, creating, fetchImpl, updateCreateBody],
	);

	const removeAttachment = (attId: string) => {
		uploadCtrlsRef.current.get(attId)?.abort();
		uploadCtrlsRef.current.delete(attId);
		const removed = attachmentsRef.current.find((a) => a.id === attId);
		const next = commitAttachments((prev) => prev.filter((a) => a.id !== attId));
		if (removed?.previewUrl) revokeLocalBlobUrl(removed.previewUrl);
		if (removed?.url) {
			const origin = lookupCropOrigin(removed.url);
			removeDraftAttachment(KB_ATT_KEY, attId);
			updateCreateBody((prev) => stripAttachmentMarkdown(prev, removed.url));
			if (!isCreateUrlReferenced(next, removed.url)) {
				evictLocalBlob(removed.url);
				clearCropOrigin(removed.url);
			}
			if (origin?.originalUrl && origin.originalUrl !== removed.url && !isCreateUrlReferenced(next, origin.originalUrl))
				evictLocalBlob(origin.originalUrl);
		}
		if (!next.some((a) => a.error)) setCreateError("");
	};

	const handleCropReplace = async (targetAtt: CreateIssueAttachment, file: File, asCopy: boolean) => {
		const localBlobUrl = createLocalBlobUrl(file);
		try {
			const uploaded = await uploadComposerFile(file, fetchImpl);
			if (!mountedRef.current) {
				revokeLocalBlobUrl(localBlobUrl);
				return;
			}
			const prevOrigin = lookupCropOrigin(targetAtt.url),
				cropTag = readCropResultTag(file);
			const origMime = prevOrigin?.originalMime ?? targetAtt.mime,
				origSize = prevOrigin?.originalSize ?? targetAtt.size;
			const rootOrigin: CropOriginRecord = {
				originalUrl: prevOrigin?.originalUrl ?? targetAtt.url, originalName: prevOrigin?.originalName ?? targetAtt.name,
				...(origMime ? { originalMime: origMime } : {}),
				...(origSize !== undefined ? { originalSize: origSize } : {}),
				...(cropTag && cropTag.mode !== "restore" ? { cropRect: cropTag.cropRect } : {}),
			};
			if (localBlobUrl && uploaded.url) registerLocalBlob(uploaded.url, localBlobUrl);
			if (uploaded.url && uploaded.url !== rootOrigin.originalUrl) {
				recordCropOrigin(uploaded.url, rootOrigin, {
					localBlobUrl, originalFile: lookupCropSourceFile(rootOrigin.originalUrl),
				});
			}
			registerCropSource(uploaded.url, { localBlobUrl });
			const patch = { ...uploaded, ...(file.type ? { mime: file.type } : {}), size: file.size };
			const next = commitAttachments((prev) =>
				asCopy
					? [...prev, { id: `kbatt-${Date.now()}-${++createAttachSeq}`, ...patch }]
					: prev.map((a) => (a.id === targetAtt.id ? { id: targetAtt.id, ...patch } : a)),
			);
			if (!asCopy && targetAtt.url && uploaded.url && bodyRef.current.includes(targetAtt.url)) {
				updateCreateBody((prev) => prev.split(targetAtt.url).join(uploaded.url));
			}
			if (
				!asCopy &&
				targetAtt.url !== uploaded.url &&
				targetAtt.url !== rootOrigin.originalUrl &&
				!isCreateUrlReferenced(next, targetAtt.url)
			) {
				evictLocalBlob(targetAtt.url);
				clearCropOrigin(targetAtt.url);
			}
		} catch (err) {
			revokeLocalBlobUrl(localBlobUrl);
			throw err;
		}
	};

	const handleCropRestore = (targetAtt: CreateIssueAttachment) => {
		const origin = lookupCropOrigin(targetAtt.url);
		if (!origin) return;
		const restored: CreateIssueAttachment = {
			id: targetAtt.id, kind: "image", name: origin.originalName, url: origin.originalUrl,
			...(origin.originalMime ? { mime: origin.originalMime } : {}),
			...(origin.originalSize !== undefined ? { size: origin.originalSize } : {}),
		};
		const next = commitAttachments((prev) => prev.map((a) => (a.id === targetAtt.id ? restored : a)));
		if (targetAtt.url && bodyRef.current.includes(targetAtt.url))
			updateCreateBody((prev) => prev.split(targetAtt.url).join(origin.originalUrl));
		if (targetAtt.url !== origin.originalUrl && !isCreateUrlReferenced(next, targetAtt.url)) {
			evictLocalBlob(targetAtt.url);
			clearCropOrigin(targetAtt.url);
		}
		registerManagedCropUrl(origin.originalUrl);
	};

	const hasUploading = attachments.some((a) => a.uploading),
		hasFailedUpload = attachments.some((a) => Boolean(a.error));
	const hasCreateDraft = Boolean(newTitle.trim() || newBody.trim() || attachments.length > 0 || newPriority !== 2);

	const handleCreateSubmit = async (dispatch: boolean) => {
		const title = newTitle.trim();
		if (!title || creating || hasUploading || hasFailedUpload || (dispatch && !canDispatch)) return;
		// Omitting assignee defaults owner-created issues to the root actor.
		const assignee = dispatch ? store.getActors().find(isRootActor)?.id : null;
		if (dispatch && !assignee) return setCreateError("暂时找不到 Leaf，请稍后再试");
		const readyAtts = attachments.filter((a) => !a.uploading && !a.error && Boolean(a.url));
		const extraMd = formatAttachmentsMarkdown(readyAtts.filter((a) => !newBody.includes(a.url)));
		const finalBody = extraMd
			? newBody
				? `${newBody}${newBody.endsWith("\n") ? "" : "\n"}${extraMd}`
				: extraMd
			: newBody;
		setCreateError(""); setCreating(true);
		try {
			const input = JSON.stringify([store.dbEpoch, title, newPriority, finalBody, assignee]);
			if (createAttempt.current?.input !== input) {
				const id = crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-");
				createAttempt.current = { input, id };
			}
			const clientMutationId = createAttempt.current.id;
			const { id } = await createIssue(
				{ title, priority: newPriority, body: finalBody, assignee, clientMutationId },
				{ store, fetchImpl },
			);
			markHintDone("board");
			createAttempt.current = null;
			if (titleRef.current === newTitle && bodyRef.current === newBody && priorityRef.current === newPriority && attachmentsRef.current === attachments) clearCreateDraft();
			closeCreate();
			onCreated?.(id);
			if (!dispatch) return showToast({ message: `已记入你的待办 ${id}，未通知 Leaf`, tone: "ok" });
			// Dispatch needs the new id, but must not keep the next draft locked.
			void submitIssueAction(
				{ kind: "reply", issueId: id, body: "请按工单标题和说明开始处理，在这里回复进展和结果。" }, undefined,
				{ store, fetchImpl },
			).then(
				() => showToast({ message: `已通知 Leaf，请在工单 ${id} 查看进展`, tone: "ok" }),
				() => showToast({ message: `${id} 已创建，但未确认送达 Leaf。请打开工单查看并回复。`, tone: "warn" }),
			);
		} catch (err) { setCreateError(`创建工单失败：${errorMessage(err, "请稍后重试")}`); } finally { setCreating(false); }
	};

	const handleCreateKeyDown = (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
		if (composingRef.current || isImeComposing(e) || e.key !== "Enter" ||
			(e.currentTarget instanceof HTMLTextAreaElement && !e.ctrlKey && !e.metaKey)) return;
		// Keep Enter from consuming focus when the primary dispatch action is
		// disabled.  The disabled button remains the visible explanation of why
		// the action cannot run yet.
		if (!newTitle.trim() || creating || hasUploading || hasFailedUpload || !canDispatch) return;
		e.preventDefault();
		void handleCreateSubmit(true);
	};
	const handleBodyPaste = async (e: ClipboardEvent<HTMLTextAreaElement>) => {
		if (creating) return;
		const { currentTarget } = e;
		const start = currentTarget.selectionStart ?? newBody.length;
		const insertRange = { start, end: currentTarget.selectionEnd ?? start };
		const files = extractClipboardUploadFiles(e.clipboardData);
		if (files.length) e.preventDefault();
		else {
			const file = await readPastedPng(e);
			if (!file || bodyInputRef.current !== currentTarget || !currentTarget.closest("dialog[open]") || currentTarget.matches(":disabled")) return;
			files.push(file);
		}
		startUploadFiles(files, { insertRange });
	};
	const handleCreateFileChange = (e: ChangeEvent<HTMLInputElement>) => {
		const files = Array.from(e.target.files ?? []),
			replaceId = replaceFailedIdRef.current;
		replaceFailedIdRef.current = null;
		e.target.value = "";
		if (files.length) startUploadFiles(files, { replaceId: replaceId ?? undefined });
	};
	const handleCreateDragEnter = (e: DragEvent<HTMLDivElement>) => {
		if (creating || !hasDraggedFiles(e.dataTransfer)) return;
		e.preventDefault();
		fileDragDepthRef.current += 1;
		if (!isDraggingFiles) setIsDraggingFiles(true);
	};
	const handleCreateDragOver = (e: DragEvent<HTMLDivElement>) => {
		if (creating || !hasDraggedFiles(e.dataTransfer)) return;
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
		if (!isDraggingFiles) setIsDraggingFiles(true);
	};
	const handleCreateDragLeave = (e: DragEvent<HTMLDivElement>) => {
		if (fileDragDepthRef.current === 0) return;
		e.preventDefault();
		if ((fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1)) === 0) setIsDraggingFiles(false);
	};
	const handleCreateDrop = (e: DragEvent<HTMLDivElement>) => {
		if (creating) return;
		const files = extractDataTransferFiles(e.dataTransfer);
		const dragging =
			fileDragDepthRef.current > 0 || isDraggingFiles || files.length > 0 || hasDraggedFiles(e.dataTransfer);
		fileDragDepthRef.current = 0;
		if (isDraggingFiles) setIsDraggingFiles(false);
		if (dragging) {
			e.preventDefault();
			if (files.length) startUploadFiles(files);
		}
	};
	const cropTargetOrigin = cropTarget?.url ? lookupCropOrigin(cropTarget.url) : null;
	return (
		<>
			<Dialog open={createOpen}
				dismissible={!creating} onClose={closeCreate} title="新建工单"
				description={canDispatch
					? "先记下来只会加入你的待办。交给 Leaf 做会立即发送任务。"
					: "先记下来只会加入你的待办。去配置模型后即可直接派发任务。"}
				dialogRoleAttr="kanban-create-issue" className="[--container-dialog:28rem]"
				footer={
					<div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
						{!canDispatch && <p className="basis-full text-caption text-muted">还没有配置可用模型，配好后就能直接派发任务</p>}
						{createError && (
							<p role="alert"
								className="max-h-24 basis-full overflow-y-auto text-caption text-danger-ink [overflow-wrap:anywhere]">
								{createError}
							</p>
						)}
						<Button size="sm" variant="ghost" disabled={creating} onClick={closeCreate}>
							取消
						</Button>
						<Button size="sm"
							variant="secondary" data-create-issue-save=""
							disabled={!newTitle.trim() || creating || hasUploading || hasFailedUpload} loading={creating}
							onClick={() => void handleCreateSubmit(false)}>
							先记下来
						</Button>
						{!canDispatch ? <Button size="sm" variant="primary" onClick={() => {
							if (onOpenSetup) { onOpenSetup(); return; }
							closeCreate();
							window.history.pushState(null, "", "/settings");
							window.dispatchEvent(new PopStateEvent("popstate"));
						}}>去配置模型</Button> : <Button size="sm"
							variant="primary" data-create-issue-submit=""
							disabled={!newTitle.trim() || creating || hasUploading || hasFailedUpload} loading={creating}
							onClick={() => void handleCreateSubmit(true)}>
							交给 Leaf 做
						</Button>}
					</div>
				}>
				<div data-create-issue-dropzone=""
					data-create-issue-dragging={isDraggingFiles ? "" : undefined} onDragEnter={handleCreateDragEnter}
					onDragOver={handleCreateDragOver} onDragLeave={handleCreateDragLeave} onDrop={handleCreateDrop}
					className={`relative rounded-sm transition-shadow ${isDraggingFiles ? "ring-2 ring-accent/35" : ""}`}>
					<input ref={fileInputRef}
						type="file" multiple data-create-issue-file-input="" onChange={handleCreateFileChange} className="hidden" />
					{isDraggingFiles && (
						<div data-create-issue-drop-hint=""
							className={cx(
								"pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-sm",
								"bg-input-surface/90 text-caption font-medium text-accent",
							)}>
							松开以上传图片或文件（单个最大 {KB_UPLOAD_LIMIT}）
						</div>
					)}
					<fieldset disabled={creating} className="space-y-3.5">
						<div className="space-y-1.5">
							<div className="flex items-center justify-between gap-2">
								<label htmlFor="kanban-create-title" className="text-caption font-medium text-ink-2">
									标题
								</label>
								{hasCreateDraft && (
									<button type="button"
										data-create-issue-clear="" onClick={clearCreateDraft}
										className="text-caption font-medium text-muted transition-colors hover:text-ink">
										清空草稿
									</button>
								)}
							</div>
							<input id="kanban-create-title"
								ref={titleInputRef} type="text" required maxLength={200} autoFocus value={newTitle}
								onChange={(e) => updateCreateTitle(e.target.value)}
								onCompositionStart={startComposition}
								onCompositionEnd={clearComposeState}
								onBlur={clearComposeState} onKeyDown={handleCreateKeyDown} placeholder="简要描述要完成的任务…"
								data-create-issue-title="" data-autofocus=""
								className={cx(
									"h-9 w-full rounded-sm border border-card-edge bg-input-surface px-3 text-meta text-ink",
									"placeholder:text-placeholder focus:border-input-focus focus:outline-none focus:ring-3",
									"focus:ring-accent/15",
								)} />
						</div>
						<div className="space-y-1.5">
							<span className="text-caption font-medium text-ink-2">优先级</span>
							<div role="radiogroup"
								aria-label="工单优先级" className="grid grid-cols-2 gap-1.5 sm:grid-cols-4"
								onKeyDown={(e) => {
									const next = nextFocusIndex(e.nativeEvent, newPriority, PRIORITY_OPTIONS.length, "both");
									if (next >= 0) {
										updateCreatePriority(next);
										e.currentTarget.querySelectorAll("button")[next]?.focus();
									}
								}}>
								{PRIORITY_OPTIONS.map((opt) => (
									<button key={opt}
										type="button" role="radio" tabIndex={newPriority === opt ? 0 : -1} aria-checked={newPriority === opt}
										data-create-issue-priority={String(opt)} onClick={() => updateCreatePriority(opt)} className={cx(
											"inline-flex h-8 items-center justify-center gap-1 rounded-sm border text-caption font-medium",
											"transition-colors",
											newPriority === opt
												? "border-transparent bg-selected text-ink"
												: "border-card-edge bg-sheet text-muted hover:bg-hover hover:text-ink",
										)}>
										<PriorityIcon priority={opt} showLabel />
									</button>
								))}
							</div>
						</div>
						<div className="space-y-1.5">
							<div className="flex items-center justify-between gap-2 text-caption font-medium text-ink-2">
								<label htmlFor="kanban-create-body">说明（可选）</label>
								<div className="flex items-center gap-2">
									{hasUploading && (
										<span data-create-issue-uploading="" className="text-muted">
											正在上传截图…
										</span>
									)}
									<button type="button"
										data-create-issue-attach="" aria-label="上传图片或文件" title={`上传图片或文件（支持粘贴或拖拽，单个最大 ${KB_UPLOAD_LIMIT}）`}
										onClick={() => {
											replaceFailedIdRef.current = null;
											fileInputRef.current?.click();
										}}
										className={cx(
											"inline-flex h-6 items-center gap-1 rounded-sm border border-card-edge bg-sheet px-2 text-caption",
											"font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink",
										)}>
										<Paperclip className="size-3" aria-hidden="true" />
										<span>添加附件</span>
									</button>
								</div>
							</div>
							{attachments.length > 0 && (
								<div data-create-issue-attachments="" className="flex flex-wrap items-center gap-1.5">
									{attachments.map((att) => {
										const imgSrc =
											att.kind === "image"
												? att.previewUrl || (att.url ? resolveApiPathUrl(resolveLocalBlobUrl(att.url)) : "")
												: "";
										const canCrop = Boolean(att.kind === "image" && att.url && !att.uploading && !att.error),
											isFailed = Boolean(att.error);
										return (
											<span key={att.id}
												data-create-issue-attachment={att.id}
												data-create-issue-attachment-status={
													isFailed ? "failed" : att.uploading ? "uploading" : "ready"
												}
												title={att.error || att.name} className={cx(
													"inline-flex h-7 items-center gap-1 rounded-pill border pl-2 pr-1 text-caption",
													isFailed
														? "max-w-full border-danger-edge bg-danger-surface text-danger-ink"
														: "max-w-[240px] border-rule bg-well text-ink-2",
												)}>
												{canCrop && imgSrc ? (
													<button type="button"
														data-create-issue-crop={att.id} aria-label={`裁剪图片 ${att.name}`} title="点击裁剪图片"
														onClick={() => setCropTarget(att)}
														className={cx(
															"inline-flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-sm ring-1",
															"ring-rule transition-shadow hover:ring-accent",
														)}>
														<img src={imgSrc}
															alt={att.name} data-create-issue-attachment-preview="" className="size-full object-cover" />
													</button>
												) : imgSrc ? (
													<img src={imgSrc}
														alt={att.name} data-create-issue-attachment-preview=""
														className={`size-5 shrink-0 rounded-sm object-cover ${att.uploading ? "opacity-70" : ""}`} />
												) : att.uploading ? (
													<Loader2 className="size-3 shrink-0 animate-spin text-muted" aria-hidden="true" />
												) : (
													<Paperclip className={`size-3 shrink-0 ${isFailed ? "text-danger-ink" : "text-muted"}`}
														aria-hidden="true" />
												)}
												<span className="truncate">{att.name}</span>
												{isFailed && (
													<button type="button"
														data-create-issue-retry-attachment={att.id}
														aria-label={att.reselect ? `重新选择附件 ${att.name}` : `重试上传 ${att.name}`}
														onClick={() => {
															if (att.file) startUploadFiles([att.file], { replaceId: att.id });
															else {
																replaceFailedIdRef.current = att.id;
																fileInputRef.current?.click();
															}
														}}
														className={cx(
															"inline-flex h-5 shrink-0 items-center gap-0.5 rounded-pill border border-danger-edge bg-sheet",
															"px-1.5 text-[11px] font-medium text-danger-ink transition-colors hover:bg-hover",
														)}>
														<RotateCcw className="size-2.5" aria-hidden="true" />
														<span>{att.reselect ? "重新选择" : "重试"}</span>
													</button>
												)}
												<button type="button"
													aria-label={`移除附件 ${att.name}`} data-create-issue-remove-attachment={att.id}
													onClick={() => removeAttachment(att.id)}
													className="inline-flex size-6 shrink-0 items-center justify-center rounded-pill text-muted hover:text-ink"
												>
													<X className="size-3" aria-hidden="true" />
												</button>
											</span>
										);
									})}
								</div>
							)}
							<InlineRefMenu
								inline
								items={bodyRefAuto.items} activeIndex={bodyRefAuto.activeIndex} listId={bodyRefAuto.listId}
								onSelect={bodyRefAuto.selectIndex} />
							<textarea
								{...bodyRefAuto.inputProps}
								id="kanban-create-body" ref={bodyInputRef} rows={3} value={newBody}
								onChange={(e) => {
									updateCreateBody(e.target.value);
									bodyRefAuto.sync(e.currentTarget);
								}}
								onSelect={(e) => bodyRefAuto.sync(e.currentTarget)} onKeyUp={(e) => bodyRefAuto.sync(e.currentTarget)}
								onClick={(e) => bodyRefAuto.sync(e.currentTarget)} onPaste={handleBodyPaste}
								onCompositionStart={startComposition}
								onCompositionEnd={(e) => {
									clearComposeState();
									bodyRefAuto.sync(e.currentTarget);
								}}
								onBlur={() => {
									clearComposeState();
									bodyRefAuto.dismiss();
								}}
								onKeyDown={(e) => { if (!bodyRefAuto.onKeyDown(e)) handleCreateKeyDown(e); }}
								placeholder="补充背景、目标或验收标准（支持粘贴、选择或拖拽截图/文件，输入 # / @ 引用）…" data-create-issue-body=""
								className={cx(
									"w-full resize-y rounded-sm border border-card-edge bg-input-surface px-3 py-2 text-meta text-ink",
									"placeholder:text-placeholder focus:border-input-focus focus:outline-none focus:ring-3",
									"focus:ring-accent/15",
								)} />
						</div>
					</fieldset>
				</div>
			</Dialog>
			{cropTarget && cropTarget.url && (
				<Suspense fallback={null}>
					<ImageCropDialog open
						src={resolveApiPathUrl(resolveLocalBlobUrl(cropTarget.url))} name={cropTarget.name} mime={cropTarget.mime}
						onClose={() => setCropTarget(null)} onConfirm={(file) => handleCropReplace(cropTarget, file, false)}
						onConfirmAsCopy={(file) => handleCropReplace(cropTarget, file, true)}
						onRestoreOriginal={cropTargetOrigin ? () => handleCropRestore(cropTarget) : undefined} />
				</Suspense>
			)}
		</>
	);
}

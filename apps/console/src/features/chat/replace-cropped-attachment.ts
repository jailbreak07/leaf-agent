import { cacheComposerImage, lookupCropOrigin, releaseComposerImages, readCropResultTag, registerCropSource, registerManagedCropUrl, type CropOriginRecord } from "@/core/state/crop-origin.ts";
import { appendDraftAttachments, readDraftAttachments, replaceDraftAttachment, type DraftAttachment } from "@/core/state/draft-attachments.ts";
import { localUploads, releaseUpload } from "@/core/state/draft-uploads.ts";
import { readDraftState, writeDraftState } from "@/core/state/drafts.ts";
import { uploadComposerAttachment } from "@/data/upload-attachment.ts";

interface CropSession {
	current: () => boolean;
	source?: File;
	upload: (files: readonly File[], reuseId: string, original: CropOriginRecord) => Promise<void>;
	newAttachmentId: () => string;
}

function originOf(image: DraftAttachment): CropOriginRecord {
	return lookupCropOrigin(image.url) ?? {
		originalUrl: image.url, originalName: image.name, originalSize: image.size, originalMime: image.mime,
	};
}

export async function replaceCroppedAttachment(key: string, id: string, file: File, session: CropSession) {
	if (!session.current()) return;
	const tag = readCropResultTag(file);
	const pending = localUploads(key).find(a => a.id === id);
	if (pending && session.source && tag?.mode === "replace") {
		// An aborted original has no remote URL. Only its File survives in
		// the bounded crop store. Reuse the slot so later images stay behind it.
		registerCropSource(pending.url, { file: session.source });
		releaseUpload(key, id, true);
		return session.upload([file], id, { ...originOf(pending), cropRect: tag.cropRect });
	}

	const old = readDraftAttachments(key).find(a => a.id === id);
	if (!old) return;
	const origin = originOf(old);
	let next: DraftAttachment;
	if (tag?.mode === "restore" && !tag.origin.originalUrl.startsWith("blob:")) {
		const { originalName: name, originalUrl: url, originalMime: mime, originalSize: size } = tag.origin;
		next = { id, kind: "image", name, url, mime, size };
		registerManagedCropUrl(url);
	} else {
		const { attachment, previewFile } = await uploadComposerAttachment(file);
		if (!session.current() || !readDraftAttachments(key).some(a => a.id === id && a.url === old.url)) return;
		next = { ...attachment, id };
		cacheComposerImage(next.url, file, null, previewFile, tag?.mode === "restore" ? undefined : { ...origin, cropRect: tag?.cropRect });
	}

	if (tag?.mode === "copy") appendDraftAttachments(key, [{ ...next, id: session.newAttachmentId() }]);
	else {
		replaceDraftAttachment(key, id, next);
		releaseComposerImages([old], readDraftAttachments(key));
	}
	const draft = readDraftState(key);
	if (draft.pending?.length) writeDraftState(key, { text: draft.text, choices: draft.choices, quote: draft.quote });
}

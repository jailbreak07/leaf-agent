// Gateway routes and helpers for file uploads, image uploads, and attachments.

export { atomicWriteFile } from '../atomic-write-sync.ts';
export { getUploadsUsedBytes } from './upload-quota.ts';
export {
  DEFAULT_UPLOAD_RATE_LIMIT_MAX,
  DEFAULT_UPLOAD_RATE_LIMIT_WINDOW_MS,
  DEFAULT_UPLOAD_QUOTA_BYTES,
  DEFAULT_UPLOAD_MAX_CONCURRENCY,
  DEFAULT_UPLOAD_MAX_INFLIGHT_BYTES,
  DEFAULT_UPLOAD_STREAM_IDLE_TIMEOUT_MS,
} from './uploads/admission.ts';
export {
  DEFAULT_ATTACHMENT_TTL_MS,
  DEFAULT_ATTACHMENT_GC_INTERVAL_MS,
  reclaimAttachmentsDir,
  scheduleAttachmentsCleanupIfDue,
  resetAttachmentsCleanupCooldownForTests,
  type ReclaimAttachmentsOptions,
  type ReclaimAttachmentsResult,
} from './uploads/attachment-reclaim.ts';
export {
  sniffAttachmentImageMime,
  sniffUploadMagicMime,
  resolveUploadExtension,
} from './uploads/mime-and-extensions.ts';
export { isValidMultiFrameGif } from './uploads/image-processing.ts';
export { handleUploads } from './uploads/route.ts';

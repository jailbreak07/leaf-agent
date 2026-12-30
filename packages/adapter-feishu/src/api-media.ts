import path from 'node:path';
import type { ImAttachment } from '../../gateway/src/index.ts';
import { UploadSecurityError } from '@leaf/platform/security-policy/upload-reader';
import { FeishuMediaValidationError } from './api-media/errors.ts';
import type {
  FeishuImageType,
  FeishuRequestOptions,
  FeishuUploadFileType,
  ResolvedFeishuConfig,
} from './types.ts';

export { FeishuApiError } from './http-timeout.ts';
export { FeishuMediaValidationError };

export { inferFeishuFileType } from './api-client.ts';

export function mapUploadSecurityError(
  err: unknown,
  filePath: string,
  kind: 'image' | 'file',
  maxBytes?: number,
): FeishuMediaValidationError {
  if (err instanceof FeishuMediaValidationError) return err;
  if (err instanceof UploadSecurityError) {
    switch (err.code) {
      case 'NOT_FOUND':
        return new FeishuMediaValidationError('FEISHU_MEDIA_NOT_FOUND', `Feishu ${kind} not found: ${filePath}`);
      case 'NOT_REGULAR_FILE':
        return new FeishuMediaValidationError('FEISHU_MEDIA_INVALID', `Feishu ${kind} is not a file: ${filePath}`);
      case 'FILE_TOO_LARGE': {
        const limit = err.maxBytes ?? maxBytes ?? 0;
        const mb = Math.round(limit / (1024 * 1024));
        return new FeishuMediaValidationError(
          'FEISHU_MEDIA_TOO_LARGE',
          `Feishu ${kind} exceeds ${mb}MB (${err.sizeBytes ?? 0}B): ${filePath}`,
        );
      }
      case 'HARDLINK_BLOCKED':
        return new FeishuMediaValidationError('FEISHU_MEDIA_HARDLINK_BLOCKED', err.message);
      case 'SYMLINK_BLOCKED':
      case 'PATH_DENIED':
      default:
        return new FeishuMediaValidationError('FEISHU_MEDIA_PATH_DENIED', err.message);
    }
  }
  return new FeishuMediaValidationError(
    'FEISHU_MEDIA_PATH_DENIED',
    err instanceof Error ? err.message : String(err),
  );
}

export function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const trimmed = headerVal.trim();
  if (!trimmed) return undefined;
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const dateMs = Date.parse(trimmed);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : undefined;
}

export type TokenProvider = (forceRefresh?: boolean, opts?: FeishuRequestOptions) => Promise<string>;

export function isStrictlyWithinDir(candidatePath: string, realDir: string): boolean {
  const rel = path.relative(realDir, candidatePath);
  if (!rel || rel === '.') return false;
  return !(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}

export async function uploadFeishuImage(
  config: ResolvedFeishuConfig,
  getTenantAccessToken: TokenProvider,
  filePath: string,
  imageType: FeishuImageType = 'message',
  opts: FeishuRequestOptions = {},
): Promise<string> {
  const upload = await import('./api-media/upload.ts');
  return upload.uploadFeishuImage(config, getTenantAccessToken, filePath, imageType, opts);
}

export async function uploadFeishuFile(
  config: ResolvedFeishuConfig,
  getTenantAccessToken: TokenProvider,
  filePath: string,
  fileType?: FeishuUploadFileType,
  fileName?: string,
  opts: FeishuRequestOptions = {},
): Promise<string> {
  const upload = await import('./api-media/upload.ts');
  return upload.uploadFeishuFile(config, getTenantAccessToken, filePath, fileType, fileName, opts);
}

export async function sweepAttachmentsDirQuota(
  realDir: string,
  config: Pick<
    ResolvedFeishuConfig,
    'maxAttachmentsDirBytes' | 'attachmentsRetentionMs' | 'attachmentsActiveGraceMs' | 'now'
  >,
  protectedDiskName?: string,
  addedBytes = 0,
  force = false,
): Promise<void> {
  const storage = await import('./api-media/storage.ts');
  return storage.sweepAttachmentsDirQuota(realDir, config, protectedDiskName, addedBytes, force);
}

export async function downloadFeishuMessageResource(params: {
  config: ResolvedFeishuConfig;
  getTenantAccessToken: TokenProvider;
  getAttachmentsDir: () => string;
  messageId: string;
  fileKey: string;
  type: 'image' | 'file';
  fileName?: string;
  onError?: (detail: string, retryable: boolean) => void;
  signal?: AbortSignal;
  backgroundRetry?: boolean;
}): Promise<ImAttachment | null> {
  const download = await import('./api-media/download.ts');
  return download.downloadFeishuMessageResource(params);
}

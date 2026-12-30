import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ImAttachment } from '../../../gateway/src/index.ts';
import { parseAttachmentDownloadUrl } from '../../../platform/src/upload-paths.ts';

export function formatAttachment(att: ImAttachment): { line: string; url?: string } {
  if (att.kind === 'file' && att.url && parseAttachmentDownloadUrl(att.url)) {
    const label = att.name.replace(/[\r\n]+/g, ' ').replace(/([\\[\]])/g, '\\$1');
    return { line: `[file: ${label}](${att.url})`, url: att.url };
  }
  if (att.kind === 'image' && att.localPath) {
    const baseName = path.win32.basename(att.localPath);
    if (baseName) {
      const safeAlt = (att.name || baseName).replace(/[\r\n]+/g, ' ').trim().replace(/([\\[\]])/g, '\\$1') || 'image';
      const url = `/api/attachments/${encodeURIComponent(baseName)}`;
      return { line: `![${safeAlt}](${url})`, url };
    }
  }
  return { line: `[${att.kind}: ${att.name}] (${att.localPath ?? att.fileKey ?? ''})` };
}

export function appendInboundAttachmentsToText(text: string, attachments: readonly ImAttachment[]): string {
  if (attachments.length === 0) return text;
  if (
    !text.trim() ||
    text === '[feishu:image]' ||
    text === '[feishu:file]' ||
    text === '[feishu:media]' ||
    text === '[feishu:audio]'
  ) {
    return attachments.map((att) => formatAttachment(att).line).join('\n');
  }
  const extra = attachments
    .map(formatAttachment)
    .filter((item) => !item.url || !text.includes(item.url))
    .map((item) => item.line);
  return extra.length > 0 ? `${text}\n${extra.join('\n')}` : text;
}

export interface ResolveAttachmentsDirOptions {
  env?: NodeJS.ProcessEnv;
  dataDir?: string | null;
  homeDir?: string;
}

function isCreatableWritableDir(targetDir: string): boolean {
  try {
    let cur = path.resolve(targetDir);
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
    const st = fs.statSync(cur);
    if (!st.isDirectory()) return false;
    fs.accessSync(cur, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveDefaultAttachmentsDir(opts?: ResolveAttachmentsDirOptions): string {
  const env = opts?.env ?? process.env;
  const explicitAttachments = env.LEAF_ATTACHMENTS_DIR?.trim();
  if (explicitAttachments) {
    return path.resolve(explicitAttachments);
  }
  const explicitDataDir = opts?.dataDir?.trim() || env.LEAF_DATA_DIR?.trim();
  if (explicitDataDir) {
    return path.join(path.resolve(explicitDataDir), 'attachments');
  }
  const home =
    opts?.homeDir?.trim() ||
    env.HOME?.trim() ||
    env.USERPROFILE?.trim() ||
    (opts?.env === undefined ? os.homedir() : '');
  if (home) {
    const homeAttachments = path.join(path.resolve(home), '.leaf', 'attachments');
    if (isCreatableWritableDir(homeAttachments)) {
      return homeAttachments;
    }
  }
  const envTmp = opts?.env !== undefined ? (env.TMPDIR?.trim() || env.TMP?.trim() || env.TEMP?.trim()) : undefined;
  const baseTmp = envTmp ? path.resolve(envTmp) : os.tmpdir();
  return path.join(baseTmp, 'leaf-attachments');
}
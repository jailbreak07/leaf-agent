import fs from 'node:fs';
import path from 'node:path';
import type { ImAttachment } from '../../../gateway/src/index.ts';
import { isRelativeDeliverablePath, resolveRelativeDeliverablePath } from '../../../platform/src/deliverables-paths.ts';
import { sniffImageMagicMime } from '../../../platform/src/model-image.ts';
import { isForbiddenUploadRootPath } from '@leaf/platform/security-policy/sensitive-path-rules';
import { validateSafeUploadPath } from '@leaf/platform/security-policy/upload-reader';
import { parseAttachmentDownloadUrl } from '../../../platform/src/upload-paths.ts';
import { findBalancedBracketCloses, findFencedCodeLines, findInlineCodeSpans, normalizeLineEndings } from '../../../platform/src/markdown-spans.ts';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

export function isImageFilePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

const MAX_LOCAL_MEDIA_PATH_LEN = 4096;
const IS_CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

export interface ExtractEmbeddedLocalMediaOptions {
  /**
   * Allowed upload root directories. When provided (including `[]`), embedded local paths
   * outside these roots or blocked by upload security policy are ignored and left as plain text.
   */
  uploadRoots?: readonly string[];
  /**
   * Optional Console base URL. When provided, banged `.html`/`.htm` deliverable embeds
   * (`![[deliverables/.../view.html|Title]]`) preserve a clickable Console standalone preview URL
   * in `cleanedText` instead of stripping the title and link to empty text.
   */
  consoleBaseUrl?: string | null;
  /**
   * Optional 1-based starting ordinal for inline image anchor markers (`[配图 N：...]`).
   * Defaults to `1`.
   */
  imageAnchorStartIndex?: number;
}

function isStrictlyWithinRoot(targetPath: string, rootPath: string): boolean {
  if (IS_CASE_INSENSITIVE_FS) {
    const rootLower = rootPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const targetLower = targetPath.replace(/\\/g, '/').toLowerCase();
    if (targetLower === rootLower) return false;
    const prefix = rootLower === '' ? '/' : `${rootLower}/`;
    return targetLower.startsWith(prefix);
  }
  const rel = path.relative(rootPath, targetPath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveCandidateUploadRoots(uploadRoots: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (p: string) => {
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  };
  for (const root of uploadRoots) {
    if (!root || !root.trim()) continue;
    const resolved = path.resolve(root);
    if (isForbiddenUploadRootPath(resolved)) continue;
    try {
      const real = fs.realpathSync(resolved);
      if (isForbiddenUploadRootPath(real)) continue;
      push(resolved);
      push(real);
    } catch {
      // Non-existent root cannot contain any real file on disk
    }
  }
  return out;
}

function tryResolveExistingLocalFile(
  candidate: string,
  allowedUploadRoots: readonly string[] | undefined,
  candidateRoots: readonly string[] | undefined,
): string | null {
  if (candidate.length > MAX_LOCAL_MEDIA_PATH_LEN || candidate.includes('](') || /[\x00-\x1f\x7f]/.test(candidate)) {
    return null;
  }
  const trimmed = candidate.trim();
  const hadFileScheme = /^file:\/\//i.test(trimmed);
  const cleaned = hadFileScheme ? trimmed.replace(/^file:\/\//i, '') : trimmed;
  if (!cleaned || cleaned.length > MAX_LOCAL_MEDIA_PATH_LEN || /^(?:https?|data):/i.test(cleaned)) {
    return null;
  }

  let resolved: string;
  let pathToValidate: string;
  if (path.isAbsolute(cleaned)) {
    resolved = path.resolve(cleaned);
    pathToValidate = cleaned;
  } else if (!hadFileScheme && isRelativeDeliverablePath(cleaned)) {
    if (allowedUploadRoots === undefined || !candidateRoots || candidateRoots.length === 0) {
      return null;
    }
    const relHit = resolveRelativeDeliverablePath(cleaned, {
      roots: allowedUploadRoots,
      allowSymlinks: false,
    });
    if (!relHit) return null;
    resolved = relHit.candidatePath;
    pathToValidate = relHit.candidatePath;
  } else {
    return null;
  }

  if (allowedUploadRoots !== undefined) {
    if (!candidateRoots || candidateRoots.length === 0) return null;
    if (!candidateRoots.some((root) => isStrictlyWithinRoot(resolved, root))) {
      return null;
    }
  }
  try {
    validateSafeUploadPath(
      pathToValidate,
      allowedUploadRoots !== undefined ? { allowRoots: allowedUploadRoots } : {},
    );
  } catch {
    return null;
  }
  return resolved;
}

function resolveEmbeddedWikiMediaPath(
  raw: string,
  allowedUploadRoots: readonly string[] | undefined,
  candidateRoots: readonly string[] | undefined,
): { resolved: string; alias?: string } | null {
  if (raw.length <= MAX_LOCAL_MEDIA_PATH_LEN) {
    const direct = tryResolveExistingLocalFile(raw, allowedUploadRoots, candidateRoots);
    if (direct) return { resolved: direct };
  }
  const pipeIdx = raw.indexOf('|');
  if (pipeIdx > 0 && pipeIdx <= MAX_LOCAL_MEDIA_PATH_LEN) {
    const byPipe = tryResolveExistingLocalFile(raw.slice(0, pipeIdx), allowedUploadRoots, candidateRoots);
    if (byPipe) {
      const alias = raw.slice(pipeIdx + 1).trim();
      return { resolved: byPipe, ...(alias ? { alias } : {}) };
    }
  }
  return null;
}

export interface ExtractedAttachmentMeta {
  readonly deliverableRelPath?: string;
  readonly label?: string;
}

export interface ExtractedLocalMediaResult {
  attachments: ImAttachment[];
  cleanedText: string;
  extractedMetaByLocalPath?: Map<string, ExtractedAttachmentMeta>;
}

function inferExtractedDeliverableRelPath(
  rawCandidate: string,
  resolvedPath: string,
  candidateRoots?: readonly string[],
): string | null {
  const cleanCandidate = rawCandidate.split('|')[0]?.split(/[?#]/)[0]?.trim() ?? '';
  if (isRelativeDeliverablePath(cleanCandidate)) {
    const norm = cleanCandidate.replace(/\\/g, '/');
    const segs = norm.split('/');
    if (!segs.some((s) => !s || s === '.' || s === '..')) return norm;
  }
  if (candidateRoots) {
    for (const root of candidateRoots) {
      if (!isStrictlyWithinRoot(resolvedPath, root)) continue;
      const rel = path.relative(root, resolvedPath).replace(/\\/g, '/');
      const m = /^(?:[^/]+\/)?(deliverables\/.+)$/.exec(rel);
      if (m && m[1]) {
        const segs = m[1].split('/');
        if (!segs.some((s) => !s || s === '.' || s === '..')) return m[1];
      }
    }
  }
  return null;
}

function buildConsoleDeliverablePreviewUrl(cleanBase: string, relDelivPath: string): string {
  const encoded = encodeURIComponent(relDelivPath);
  const seg1 = relDelivPath.split('/')[1] ?? '';
  if (/\.html?$/i.test(relDelivPath)) {
    const issueQuery = /^I\d+$/.test(seg1) ? `&issueId=${encodeURIComponent(seg1)}` : '';
    return `${cleanBase}/api/deliverables/${encoded}/1/page?standalone=1${issueQuery}`;
  }
  if (/\.(?:md|markdown)$/i.test(relDelivPath)) {
    const targetQuery = /^I\d+$/.test(seg1)
      ? `&issue=${encodeURIComponent(seg1)}`
      : `&ref=${encoded}`;
    return `${cleanBase}/artifacts?path=${encoded}${targetQuery}`;
  }
  return `${cleanBase}/api/deliverables/${encoded}/1/raw`;
}

const EMPTY_CONTAINER_MARKER_RE = /^(?:[ \t]*>)*(?:[ \t]*(?:[-*+]|\d+[.)]))?[ \t]*$/;

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 11 || code === 12 || code === 13;
}

/**
 * Extract upload-allowed local image/file paths embedded via `![alt](/path)`, `[label](deliverables/...)`,
 * or `(!)?[[/path]]` outside fenced code blocks and inline code spans:
 * - strips extracted `![[...]]` and `![alt](local-path)` local-media embed tokens from `cleanedText`, and
 * - replaces extracted unbanged `[[path|title]]` and `[label](local-path)` tokens with readable titles
 *   so outbound Feishu messages never leak raw `[[...]]` markers, host paths, or dead relative links.
 */
export function extractAndStripEmbeddedLocalMedia(
  text: string,
  opts?: ExtractEmbeddedLocalMediaOptions,
): ExtractedLocalMediaResult {
  if (!text) return { attachments: [], cleanedText: text };

  const normalized = normalizeLineEndings(text);
  const cleanBase = opts?.consoleBaseUrl?.trim().replace(/\/+$/, '') || '';
  const allowedUploadRoots = opts?.uploadRoots;
  const candidateRoots =
    allowedUploadRoots !== undefined ? resolveCandidateUploadRoots(allowedUploadRoots) : undefined;
  if (candidateRoots !== undefined && candidateRoots.length === 0) {
    return { attachments: [], cleanedText: normalized };
  }

  const lines = normalized.split('\n');
  const fenced = findFencedCodeLines(lines, { closeUnclosedAtEof: true });

  const attachments: ImAttachment[] = [];
  const extractedMetaByLocalPath = new Map<string, ExtractedAttachmentMeta>();
  const seen = new Set<string>();
  const imageOrdinalByLocalPath = new Map<string, number>();
  let nextImageOrdinal =
    typeof opts?.imageAnchorStartIndex === 'number' && Number.isFinite(opts.imageAnchorStartIndex) && opts.imageAnchorStartIndex >= 1
      ? Math.floor(opts.imageAnchorStartIndex)
      : 1;
  const formatInlineImageAnchor = (resolved: string, rawCaption?: string): string => {
    let ordinal = imageOrdinalByLocalPath.get(resolved);
    if (ordinal === undefined) {
      ordinal = nextImageOrdinal;
      nextImageOrdinal += 1;
      imageOrdinalByLocalPath.set(resolved, ordinal);
    }
    const cleanCaption = (rawCaption ?? '').replace(/[\r\n]+/g, ' ').trim();
    return cleanCaption ? `[配图 ${ordinal}：${cleanCaption}]` : `[配图 ${ordinal}]`;
  };
  const add = (resolved: string | null, rawCandidate?: string, label?: string) => {
    if (!resolved) return;
    if (!extractedMetaByLocalPath.has(resolved)) {
      const deliverableRelPath = rawCandidate
        ? inferExtractedDeliverableRelPath(rawCandidate, resolved, candidateRoots) ?? undefined
        : undefined;
      if (deliverableRelPath || label) {
        extractedMetaByLocalPath.set(resolved, {
          ...(deliverableRelPath ? { deliverableRelPath } : {}),
          ...(label ? { label } : {}),
        });
      }
    }
    if (seen.has(resolved)) return;
    seen.add(resolved);
    const kind = isImageFilePath(resolved) ? 'image' : 'file';
    attachments.push({ kind, type: kind, name: path.basename(resolved), localPath: resolved });
  };

  let modifiedAny = false;
  let anyEmptyRemoval = false;
  let anyImageAnchor = false;
  let hasAnyNonAnchorProse = false;
  const lineWasStripped = lines.map(() => false);
  const outLines = lines.map((line, i) => {
    if (fenced[i] || (!line.includes('[[') && !line.includes(']('))) {
      if (line.trim().length > 0) hasAnyNonAnchorProse = true;
      return line;
    }

    const codeSpans = findInlineCodeSpans(line);
    const { doubleClose, singleClose } = findBalancedBracketCloses(line, codeSpans);
    const editRanges: Array<{ start: number; end: number; replacement: string; isImageAnchor?: boolean }> = [];
    let nextUrlStop: Int32Array | null = null;
    if (line.includes('](')) {
      nextUrlStop = new Int32Array(line.length + 1);
      let stop = line.length;
      nextUrlStop[line.length] = stop;
      for (let k = line.length - 1; k >= 0; k -= 1) {
        const c = line.charCodeAt(k);
        if (c === 41 || isWhitespaceCode(c)) stop = k;
        nextUrlStop[k] = stop;
      }
    }

    let pos = 0;
    let codeIdx = 0;

    while (pos < line.length) {
      while (codeIdx < codeSpans.length && codeSpans[codeIdx]![1] <= pos) {
        codeIdx += 1;
      }
      if (codeIdx < codeSpans.length && pos >= codeSpans[codeIdx]![0]) {
        pos = codeSpans[codeIdx]![1];
        continue;
      }

      const ch = line[pos];
      if (ch === '!' && line[pos + 1] === '[') {
        if (line[pos + 2] === '[') {
          const closePos = doubleClose.get(pos + 1);
          if (closePos !== undefined && closePos > pos + 3) {
            const rawInner = line.slice(pos + 3, closePos);
            const match = resolveEmbeddedWikiMediaPath(
              rawInner,
              allowedUploadRoots,
              candidateRoots,
            );
            if (match) {
              const label = match.alias || path.basename(match.resolved);
              add(match.resolved, rawInner, label);
              const relDeliv = cleanBase
                ? inferExtractedDeliverableRelPath(rawInner, match.resolved, candidateRoots)
                : null;
              if (cleanBase && relDeliv && /\.html?$/i.test(match.resolved)) {
                editRanges.push({
                  start: pos,
                  end: closePos + 2,
                  replacement: `[${label.replace(/([[\]])/g, '\\$1')}](${buildConsoleDeliverablePreviewUrl(cleanBase, relDeliv)})`,
                });
              } else if (isImageFilePath(match.resolved)) {
                anyImageAnchor = true;
                editRanges.push({
                  start: pos,
                  end: closePos + 2,
                  replacement: formatInlineImageAnchor(match.resolved, match.alias),
                  isImageAnchor: true,
                });
              } else {
                editRanges.push({ start: pos, end: closePos + 2, replacement: '' });
              }
              pos = closePos + 2;
              continue;
            }
          }
          pos += 1;
          continue;
        }

        const closePos = singleClose.get(pos + 1);
        if (closePos !== undefined && nextUrlStop && line[closePos + 1] === '(') {
          const urlStart = closePos + 2;
          const u = nextUrlStop[urlStart]!;
          if (u < line.length && line[u] === ')' && u > urlStart && u - urlStart <= MAX_LOCAL_MEDIA_PATH_LEN) {
            const rawTarget = line.slice(urlStart, u);
            const resolved = tryResolveExistingLocalFile(
              rawTarget,
              allowedUploadRoots,
              candidateRoots,
            );
            if (resolved) {
              const rawAlt = line.slice(pos + 2, closePos).trim();
              const altLabel = rawAlt || path.basename(resolved);
              add(resolved, rawTarget, altLabel);
              const relDeliv = cleanBase
                ? inferExtractedDeliverableRelPath(rawTarget, resolved, candidateRoots)
                : null;
              if (cleanBase && relDeliv && /\.html?$/i.test(resolved)) {
                editRanges.push({
                  start: pos,
                  end: u + 1,
                  replacement: `[${altLabel.replace(/([[\]])/g, '\\$1')}](${buildConsoleDeliverablePreviewUrl(cleanBase, relDeliv)})`,
                });
              } else if (isImageFilePath(resolved)) {
                anyImageAnchor = true;
                editRanges.push({
                  start: pos,
                  end: u + 1,
                  replacement: formatInlineImageAnchor(resolved, rawAlt),
                  isImageAnchor: true,
                });
              } else {
                editRanges.push({ start: pos, end: u + 1, replacement: '' });
              }
              pos = u + 1;
              continue;
            }
          }
        }
        pos += 2;
        continue;
      }

      if (ch === '[' && line[pos + 1] === '[') {
        const closePos = doubleClose.get(pos);
        if (closePos !== undefined && closePos > pos + 2) {
          const rawInner = line.slice(pos + 2, closePos);
          const match = resolveEmbeddedWikiMediaPath(
            rawInner,
            allowedUploadRoots,
            candidateRoots,
          );
          if (match) {
            const label = match.alias || path.basename(match.resolved);
            add(match.resolved, rawInner, label);
            editRanges.push({
              start: pos,
              end: closePos + 2,
              replacement: label,
            });
            pos = closePos + 2;
            continue;
          }
        }
        pos += 1;
        continue;
      }

      if (ch === '[') {
        const closePos = singleClose.get(pos);
        if (closePos !== undefined && nextUrlStop && line[closePos + 1] === '(') {
          const urlStart = closePos + 2;
          const u = nextUrlStop[urlStart]!;
          if (u < line.length && line[u] === ')' && u > urlStart && u - urlStart <= MAX_LOCAL_MEDIA_PATH_LEN) {
            const rawTarget = line.slice(urlStart, u);
            const resolved = tryResolveExistingLocalFile(
              rawTarget,
              allowedUploadRoots,
              candidateRoots,
            );
            if (resolved) {
              const label = line.slice(pos + 1, closePos).trim() || path.basename(resolved);
              add(resolved, rawTarget, label);
              editRanges.push({ start: pos, end: u + 1, replacement: label });
              pos = u + 1;
              continue;
            }
          }
        }
        pos += 1;
        continue;
      }

      pos += 1;
    }

    if (editRanges.length === 0) {
      if (line.trim().length > 0) hasAnyNonAnchorProse = true;
      return line;
    }
    modifiedAny = true;
    const hasEmptyRemoval = editRanges.some((r) => r.replacement === '');
    if (hasEmptyRemoval) {
      anyEmptyRemoval = true;
      lineWasStripped[i] = true;
    }

    let out = '';
    let outWithoutAnchors = '';
    let last = 0;
    for (const { start, end, replacement, isImageAnchor } of editRanges) {
      const before = line.slice(last, start);
      let afterStart = end;
      if (replacement === '') {
        const prevChar =
          before.length > 0 ? before[before.length - 1] : out.length > 0 ? out[out.length - 1] : '';
        const nextChar = afterStart < line.length ? line[afterStart] : '';
        if ((prevChar === ' ' || prevChar === '\t') && (nextChar === ' ' || nextChar === '\t')) {
          afterStart += 1;
        }
        out += before;
        outWithoutAnchors += before;
      } else {
        out += before + replacement;
        outWithoutAnchors += isImageAnchor ? before : before + replacement;
      }
      last = afterStart;
    }
    const tail = line.slice(last);
    out += tail;
    outWithoutAnchors += tail;

    if (!EMPTY_CONTAINER_MARKER_RE.test(outWithoutAnchors)) {
      hasAnyNonAnchorProse = true;
    }

    if (!hasEmptyRemoval) {
      return editRanges.some((r) => r.isImageAnchor) ? out.replace(/[ \t]+$/, '') : out;
    }
    if (EMPTY_CONTAINER_MARKER_RE.test(out)) return '';
    let tidy = out.replace(/[ \t]+$/, '');
    if (!/^[ \t]/.test(line)) {
      tidy = tidy.replace(/^[ \t]+/, '');
    }
    return tidy;
  });

  if (!modifiedAny) {
    return { attachments, cleanedText: normalized, extractedMetaByLocalPath };
  }
  if (anyImageAnchor && !hasAnyNonAnchorProse) {
    return { attachments, cleanedText: '', extractedMetaByLocalPath };
  }
  if (!anyEmptyRemoval) {
    return { attachments, cleanedText: outLines.join('\n').trimEnd(), extractedMetaByLocalPath };
  }

  let startIdx = 0;
  let firstNonEmpty = 0;
  while (firstNonEmpty < outLines.length && outLines[firstNonEmpty] === '') {
    firstNonEmpty += 1;
  }
  if (firstNonEmpty > 0 && lineWasStripped.slice(0, firstNonEmpty).some(Boolean)) {
    startIdx = firstNonEmpty;
  }

  const collapsed: string[] = [];
  let consecutiveEmpty = 0;
  for (let i = startIdx; i < outLines.length; i += 1) {
    const line = outLines[i]!;
    if (fenced[i]) {
      consecutiveEmpty = 0;
      collapsed.push(line);
      continue;
    }
    if (line === '') {
      consecutiveEmpty += 1;
      if (consecutiveEmpty <= 1) collapsed.push('');
    } else {
      consecutiveEmpty = 0;
      collapsed.push(line);
    }
  }

  return {
    attachments,
    cleanedText: collapsed.join('\n').trimEnd(),
    extractedMetaByLocalPath,
  };
}

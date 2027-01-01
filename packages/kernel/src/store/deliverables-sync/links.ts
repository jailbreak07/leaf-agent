import fs from 'node:fs';
import path from 'node:path';
import {
  actorDeliverablePath,
  isSanitizedDeliverableTarget,
  isSensitiveFilePath,
  leafWorkspacePath,
} from '../../../../platform/src/index.ts';
import { stripCodeFromMarkdown } from '../../../../store/src/index.ts';

const LINK_RE = /(!)?\[\[([^\]\n]+)\]\]/g;
const ISSUE_EMBED_RE = /!\[\[(I\d+)(?:[|#][^\]\n]*)?\]\]/gi;
const RECORD_REF_RE = /^(?:note|tool|message|input|reply|compaction|issue|I)\d+(?:#.+)?$/i;
const PLACEHOLDER_RECORD_REF_RE =
  /^(?:note|tool|message|input|reply|compaction|issue|inbox)(?:[NXYnxy]|<[^>]+>|:[A-Za-z0-9._:*<>-]+)?$/i;
const ISSUE_PLACEHOLDER_RE = /^I(?:x{2,}|n|<[^>]+>)$/i;
const TEMPLATE_ANGLE_OR_BRACE_RE = /<[^>\s/][^>]*>|\{[^{}\s/][^{}]*\}/;
const PLACEHOLDER_PATH_PREFIX_RE = /^(?:~\/|\/)?(?:abs|absolute|your|path)\/(?:to|path)\//i;
const PLACEHOLDER_PATH_SEGMENT_SET = new Set([
  '路径',
  '绝对路径',
  '文件路径',
  '目标路径',
  '本地路径',
  '输出路径',
  '报告路径',
  '示例路径',
  '图片或文件',
  '文件或图片',
  '文件名',
  '文件',
  '图片',
  'xxx',
  'yyy',
  'zzz',
  'placeholder',
]);
const PLACEHOLDER_BASENAME_STEM_RE =
  /^(?:x{3,}|y{3,}|z{3,}|文件名|文件|图片或文件|文件或图片|路径|文件路径|绝对路径|示例|placeholder)$/i;
export const DEFAULT_LOCAL_DELIVERABLE_HOST = 'local';
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const HOST_CAPTURE_RE = /^([A-Za-z0-9._-]{2,}):(~[\\/]|\/)/;
const VIRTUAL_FS_PREFIX_RE = /^\/(?:proc|sys|dev)(?:\/|$)/;

export function stripHostPrefix(raw: string): string {
  if (WINDOWS_DRIVE_PATH_RE.test(raw)) return raw;
  const m = HOST_CAPTURE_RE.exec(raw);
  return m ? raw.slice(m[0].length - m[2]!.length) : raw;
}

export function isVirtualFsPath(cleaned: string): boolean {
  return VIRTUAL_FS_PREFIX_RE.test(cleaned);
}

function isSensitiveDeliverableTarget(raw: string): boolean {
  const cleaned = stripHostPrefix(raw);
  return isSensitiveFilePath(cleaned, { resolveSymlinks: false }).blocked || isVirtualFsPath(cleaned);
}

/**
 * Rejects template/documentation placeholders (e.g. `/路径/xxx.html`, `/路径/图片或文件`,
 * `/abs/path/file.html`, `messageN / noteN`, `<file>.html`, `inbox:...`) that are not real
 * file deliverables.
 */
export function isTemplatePlaceholderDeliverableTarget(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/^inbox:/i.test(trimmed)) return true;
  if (TEMPLATE_ANGLE_OR_BRACE_RE.test(trimmed)) return true;
  const stripped = stripHostPrefix(trimmed).replaceAll('\\', '/');
  if (!stripped) return true;
  if (PLACEHOLDER_RECORD_REF_RE.test(stripped) || ISSUE_PLACEHOLDER_RE.test(stripped)) return true;
  if (PLACEHOLDER_PATH_PREFIX_RE.test(stripped)) return true;

  const withoutTrailingSlash = stripped.replace(/\/+$/, '');
  const segments = withoutTrailingSlash.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) return true;

  for (const seg of segments) {
    if (PLACEHOLDER_PATH_SEGMENT_SET.has(seg.toLowerCase())) return true;
  }
  if (
    segments.length <= 3 &&
    segments.every((seg) => PLACEHOLDER_RECORD_REF_RE.test(seg) || ISSUE_PLACEHOLDER_RE.test(seg))
  ) {
    return true;
  }
  const lastSeg = segments[segments.length - 1] ?? '';
  const dotIdx = lastSeg.lastIndexOf('.');
  const stem = dotIdx > 0 ? lastSeg.slice(0, dotIdx) : lastSeg;
  if (PLACEHOLDER_BASENAME_STEM_RE.test(stem)) return true;
  return false;
}

export interface ExtractLinksOptions {
  /**
   * When true, plain unprefixed local absolute (`/...`) paths — excluding tilde (`~/...`),
   * macOS cross-host (`/Users/...`), and Gateway-remappable workspace
   * and actor report paths — must exist on disk (`fs.existsSync`)
   * before they are indexed as new deliverables.
   * Defaults to `true` unless explicitly overridden via `requireExistingLocalPath` or
   * `LEAF_DELIVERABLES_REQUIRE_EXISTING_PATH`.
   */
  readonly requireExistingLocalPath?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Already-indexed deliverable paths for the current source (e.g. during issue re-sync).
   * Paths in this set skip the local disk existence check so re-syncing an issue never deletes
   * or marks `removed_from_source = 1` on existing rows solely because a file moved or aged out.
   */
  readonly preserveExistingPaths?: ReadonlySet<string>;
  /**
   * Optional pre-probed local path existence map (`target -> exists`) computed strictly OUTSIDE
   * SQLite `BEGIN IMMEDIATE`. When a target is present in this map, `extractLinks` uses the
   * pre-probed result with ZERO synchronous `fs.existsSync` syscalls.
   */
  readonly preCheckedLocalPaths?: ReadonlyMap<string, boolean>;
}

export function shouldRequireExistingLocalPath(opts: ExtractLinksOptions = {}): boolean {
  if (typeof opts.requireExistingLocalPath === 'boolean') {
    return opts.requireExistingLocalPath;
  }
  const env = opts.env ?? process.env;
  const raw = env.LEAF_DELIVERABLES_REQUIRE_EXISTING_PATH?.trim().toLowerCase();
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true;
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false;
  return true;
}

function isCrossHostOrRemappablePath(target: string): boolean {
  if (!WINDOWS_DRIVE_PATH_RE.test(target) && HOST_CAPTURE_RE.test(target)) return true;
  const slashTarget = target.replaceAll('\\', '/');
  if (slashTarget.startsWith('~/') || slashTarget.startsWith('/Users/')) return true;
  return Boolean(leafWorkspacePath(slashTarget) || actorDeliverablePath(slashTarget));
}

function needsLocalDeliverableExistenceCheck(target: string): boolean {
  if (isCrossHostOrRemappablePath(target)) return false;
  if (!target.startsWith('/') && !WINDOWS_DRIVE_PATH_RE.test(target)) return false;
  if (WINDOWS_DRIVE_PATH_RE.test(target) && process.platform !== 'win32') return false;
  return true;
}

function localDeliverablePathExists(target: string): boolean {
  if (!needsLocalDeliverableExistenceCheck(target)) return true;
  try {
    return fs.existsSync(target);
  } catch {
    return false;
  }
}

async function localDeliverablePathExistsAsync(target: string): Promise<boolean> {
  if (!needsLocalDeliverableExistenceCheck(target)) return true;
  try {
    await fs.promises.access(target);
    return true;
  } catch {
    return false;
  }
}

function collectCandidateLocalDeliverablePaths(
  texts: readonly (string | null | undefined)[],
  opts: ExtractLinksOptions = {},
): Set<string> {
  const candidates = new Set<string>();
  const lexicalOpts: ExtractLinksOptions = { ...opts, requireExistingLocalPath: false };
  for (const t of texts) {
    if (!t || !t.includes('[[')) continue;
    for (const link of extractLinks(t, lexicalOpts)) {
      if (needsLocalDeliverableExistenceCheck(link.path)) {
        candidates.add(link.path);
      }
    }
  }
  return candidates;
}

/**
 * Probes local disk existence for candidate deliverable links strictly OUTSIDE SQLite
 * `BEGIN IMMEDIATE` (synchronous variant for startup/backfill paths).
 */
export function preCheckLocalDeliverablePaths(
  texts: readonly (string | null | undefined)[],
  opts: ExtractLinksOptions = {},
): Map<string, boolean> {
  const out = new Map<string, boolean>();
  if (!shouldRequireExistingLocalPath(opts)) return out;
  for (const candidate of collectCandidateLocalDeliverablePaths(texts, opts)) {
    out.set(candidate, localDeliverablePathExists(candidate));
  }
  return out;
}

/**
 * Async companion to `preCheckLocalDeliverablePaths`: probes local disk existence via
 * `fs.promises.access` with bounded concurrency strictly OUTSIDE SQLite `BEGIN IMMEDIATE`.
 */
export async function preCheckLocalDeliverablePathsAsync(
  texts: readonly (string | null | undefined)[],
  opts: ExtractLinksOptions = {},
): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  if (!shouldRequireExistingLocalPath(opts)) return out;
  const candidates = [...collectCandidateLocalDeliverablePaths(texts, opts)];
  if (candidates.length === 0) return out;
  const concurrency = Math.min(8, candidates.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < candidates.length) {
      const idx = cursor;
      cursor += 1;
      const target = candidates[idx]!;
      out.set(target, await localDeliverablePathExistsAsync(target));
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return out;
}

export function guessFormat(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'md';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  if (
    lower.endsWith('.png') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.webp') ||
    lower.endsWith('.gif') ||
    lower.endsWith('.svg')
  ) {
    return 'image';
  }
  if (lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.json') || lower.endsWith('.jsonl')) return 'json';
  if (lower.endsWith('.csv') || lower.endsWith('.tsv')) return 'csv';
  if (lower.endsWith('.txt') || lower.endsWith('.log')) return 'txt';
  return 'other';
}

export function baseName(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned || p;
}

export function firstLine(text: string, maxLen = 80): string | undefined {
  for (const raw of text.split('\n')) {
    const t = raw.replace(/^#+\s*/, '').trim();
    if (t) return t.length > maxLen ? `${t.slice(0, maxLen - 1)}…` : t;
  }
  return undefined;
}

export function safeJson(raw: string): Record<string, unknown> {
  if (!raw || raw === '{}') return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function extractInboxTextFromPayloadStr(rawPayload: string): string {
  if (!rawPayload) return '';
  const trimmed = rawPayload.trim();
  if (!trimmed.startsWith('{')) return rawPayload;
  const p = safeJson(trimmed);
  for (const key of ['text', 'body', 'message', 'goal'] as const) {
    if (typeof p[key] === 'string' && (p[key] as string).length > 0) {
      return p[key] as string;
    }
  }
  return '';
}

export interface ExtractedLink {
  n: number;
  path: string;
  name: string;
  format: string;
  role: string;
}

export interface DeliverableLinkKeyOptions {
  readonly aliases?: Readonly<Record<string, string>>;
}

export function canonicalizeDeliverableLinkKey(
  rawPath: string,
  opts: DeliverableLinkKeyOptions = {},
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';

  const qIdx = trimmed.indexOf('?');
  const hIdx = trimmed.indexOf('#');
  const cutIdx =
    qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : qIdx >= 0 ? qIdx : hIdx;
  const withoutSuffix = (cutIdx >= 0 ? trimmed.slice(0, cutIdx) : trimmed).trim();
  if (!withoutSuffix) return '';

  const hostMatch = !WINDOWS_DRIVE_PATH_RE.test(withoutSuffix)
    ? HOST_CAPTURE_RE.exec(withoutSuffix)
    : null;
  const existingHost = hostMatch ? hostMatch[1]! : null;
  let inner = hostMatch
    ? withoutSuffix.slice(hostMatch[0].length - hostMatch[2]!.length)
    : withoutSuffix;

  const normalizeInner = (val: string): string => {
    const posix = val.replaceAll('\\', '/');
    if (posix.startsWith('~/')) {
      const sub = path.posix.normalize(posix.slice(2));
      return sub && sub !== '.' && sub !== '..' && !sub.startsWith('../') ? `~/${sub}` : posix;
    }
    if (WINDOWS_DRIVE_PATH_RE.test(posix)) {
      const drive = posix[0]!.toUpperCase();
      const rest = path.posix.normalize(posix.slice(2));
      return `${drive}:${rest.startsWith('/') ? rest : `/${rest}`}`;
    }
    return path.posix.normalize(posix);
  };

  inner = normalizeInner(inner);

  if (opts.aliases) {
    const entries = Object.entries(opts.aliases)
      .map(
        ([fromRaw, toRaw]) =>
          [
            fromRaw.trim().replaceAll('\\', '/').replace(/\/+$/, ''),
            toRaw.trim().replaceAll('\\', '/').replace(/\/+$/, ''),
          ] as const,
      )
      .filter(([from, to]) => Boolean(from && to))
      .sort((a, b) => b[0].length - a[0].length);
    for (const [from, to] of entries) {
      const matches = WINDOWS_DRIVE_PATH_RE.test(from)
        ? inner.toLowerCase() === from.toLowerCase() || inner.toLowerCase().startsWith(`${from.toLowerCase()}/`)
        : inner === from || inner.startsWith(`${from}/`);
      if (matches) {
        const tail = inner.slice(from.length).replace(/^\/+/, '');
        inner = normalizeInner(tail ? `${to}/${tail}` : to);
        break;
      }
    }
  }

  inner = leafWorkspacePath(inner) ?? inner;

  if (inner.startsWith('~/')) {
    const host = existingHost && existingHost !== 'mac' ? existingHost : DEFAULT_LOCAL_DELIVERABLE_HOST;
    return `${host}:${inner}`;
  }
  return existingHost ? `${existingHost}:${inner}` : inner;
}

/**
 * Returns path spellings that can identify one candidate deliverable.
 * Candidate reports and issue replies may cross absolute, workspace-relative,
 * and local-host (`local:~/...`) forms while referring to the same issue file.
 */
export function deliverableAttributionPathAliases(rawPath: string): string[] {
  const trimmed = rawPath.trim();
  if (!trimmed) return [];
  const aliases = new Set<string>([trimmed]);
  const canonical = canonicalizeDeliverableLinkKey(trimmed);
  if (canonical) aliases.add(canonical);

  const slashPath = stripHostPrefix(trimmed).replaceAll('\\', '/');
  const issueRelative = /(?:^|\/)(deliverables\/I\d+\/.+)$/i.exec(slashPath)?.[1];
  if (issueRelative) aliases.add(path.posix.normalize(issueRelative));
  return [...aliases];
}

/** Store one stable key while trigger matching accepts the other path forms. */
export function canonicalizeDeliverableAttributionPath(rawPath: string): string {
  const aliases = deliverableAttributionPathAliases(rawPath);
  const relative = aliases.find((alias) => /^deliverables\/I\d+\//i.test(alias));
  return relative ?? (canonicalizeDeliverableLinkKey(rawPath) || rawPath.trim());
}

export function extractLinks(text: string, opts: ExtractLinksOptions = {}): ExtractedLink[] {
  if (!text || !text.includes('[[')) return [];
  const cleaned = stripCodeFromMarkdown(text);
  if (!cleaned.includes('[[')) return [];
  const requireExistingLocal = shouldRequireExistingLocalPath(opts);
  const out: ExtractedLink[] = [];
  const seenByCanonical = new Map<string, ExtractedLink>();
  LINK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LINK_RE.exec(cleaned)) !== null) {
    const isEmbed = Boolean(m[1]);
    const rawInner = m[2]!;
    let target = rawInner.trim();
    const pipeIdx = target.indexOf('|');
    if (pipeIdx >= 0 && target[pipeIdx + 1] !== '|') target = target.slice(0, pipeIdx).trim();
    const hashIdx = target.indexOf('#');
    if (hashIdx >= 0) target = target.slice(0, hashIdx).trim();
    const queryIdx = target.indexOf('?');
    if (queryIdx >= 0) target = target.slice(0, queryIdx).trim();
    target = target.replace(/^["'`]+|["'`]+$/g, '').trim();
    if (!target || RECORD_REF_RE.test(target) || isSensitiveDeliverableTarget(target)) continue;
    if (isTemplatePlaceholderDeliverableTarget(target)) continue;
    if (!isSanitizedDeliverableTarget(target, { requireAbsoluteOrTilde: false, isEmbed, rawInner })) continue;
    if (
      requireExistingLocal &&
      !opts.preserveExistingPaths?.has(target)
    ) {
      const preChecked = opts.preCheckedLocalPaths?.get(target);
      const exists = preChecked !== undefined ? preChecked : localDeliverablePathExists(target);
      if (!exists) continue;
    }
    const canonicalKey = canonicalizeDeliverableLinkKey(target);
    const existing = seenByCanonical.get(canonicalKey);
    if (existing) {
      if (isEmbed && existing.role !== 'embed') {
        existing.role = 'embed';
      }
      continue;
    }
    const entry: ExtractedLink = {
      n: out.length,
      path: target,
      name: baseName(target),
      format: guessFormat(target),
      role: isEmbed ? 'embed' : 'link',
    };
    seenByCanonical.set(canonicalKey, entry);
    out.push(entry);
  }
  return out;
}

export function extractEmbeddedIssueIds(text: string): string[] {
  if (!text || !text.includes('![[')) return [];
  const cleaned = stripCodeFromMarkdown(text);
  if (!cleaned.includes('![[')) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  ISSUE_EMBED_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ISSUE_EMBED_RE.exec(cleaned)) !== null) {
    const id = m[1]!.toUpperCase();
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function extractIssueLinks(
  body: string,
  meta: Record<string, unknown>,
  opts?: ExtractLinksOptions,
): ExtractedLink[] {
  const resultText = typeof meta.result === 'string' ? meta.result : '';
  const combined = resultText ? `${body}\n${resultText}` : body;
  return extractLinks(combined, opts);
}

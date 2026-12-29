import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  actorDeliverablePath,
  isSanitizedDeliverableTarget,
  isSensitiveFilePath,
  isSyntheticInboxKind,
  leafWorkspacePath,
} from '../../../platform/src/index.ts';
import {
  isOwnerInboxMessage,
  ownerInboxSqlPredicate,
  stripCodeFromMarkdown,
} from '../../../store/src/index.ts';

export { stripCodeFromMarkdown };
import { hasTable } from './schema.ts';
import {
  DELIVERABLE_VERSION_HASH_HEAD_TAIL_PREFIX,
  indexDeliverableInTx,
  preExtractDeliverableBodiesForPaths,
  preHashDeliverableFilesForPaths,
  preHashOversizedDeliverableMigrationForPaths,
  type PreExtractedDeliverableBody,
} from './search-index-writer.ts';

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

export const NON_HUMAN_INBOX_KINDS_SQL =
  `'alarm', 'idle_sweep', 'discovery_hint', 'wait.satisfied', 'issue.read', 'settings.update', 'dream', 'compact'`;

export const ISSUE_DIRECT_EXPOSURE_SQL = `owner_exposed_at IS NOT NULL
  OR (json_valid(meta) AND (
    LOWER(TRIM(COALESCE(CAST(json_extract(meta, '$.decidedBy') AS TEXT), ''))) IN ('user', 'owner')
  ))`;

export const SYNC_ACTION_EXPOSURE_SQL = `entity_type = 'issue'
  AND json_valid(payload)
  AND (
    json_extract(payload, '$.ownerExposedAt') IS NOT NULL
  )`;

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

export interface PreExtractDeliverableTextsOptions extends ExtractLinksOptions {
  readonly db?: DatabaseSync | null;
  readonly workspaceRoots?: readonly string[];
}

/**
 * Extracts unique `[[path]]` links from one or more markdown/text strings and
 * computes raw-file SHA-256 hashes (for ALL deliverable formats including PDF/binary)
 * strictly OUTSIDE SQLite `BEGIN IMMEDIATE`.
 */
export function preHashDeliverableFilesForTexts(
  texts: readonly (string | null | undefined)[],
  opts?: PreExtractDeliverableTextsOptions,
): Map<string, string | null> {
  const paths = new Set<string>();
  for (const t of texts) {
    if (!t || !t.includes('[[')) continue;
    for (const link of extractLinks(t, opts)) {
      paths.add(link.path);
    }
  }
  if (paths.size === 0) return new Map();
  return preHashDeliverableFilesForPaths(paths, {
    ...(opts?.workspaceRoots !== undefined ? { workspaceRoots: opts.workspaceRoots } : {}),
    ...(opts?.db !== undefined ? { db: opts.db } : {}),
    ...(opts?.env !== undefined ? { env: opts.env } : {}),
  });
}

/**
 * Strict Front-Stage Human-Exposure Gate ([BLOCKING-1]):
 * An issue counts as human-exposed iff ANY of these objective DB facts hold:
 *  - `issues.owner_exposed_at IS NOT NULL`
 *  - `issues.meta` proves prior user handoff/decision (`decidedBy = 'user'`)
 *  - Historical `sync_actions` shows the issue was ever assigned to `'user'`
 *  - Historical `inbox` shows an Owner `issue_say` (`user`/`owner`/`im:*`) or outbound `issue_say` to `'user'`
 *  - Historical outbound `inbox` (`target_actor_id = 'user'`) embedded `![[Ixxxx]]` (outside code blocks)
 */
export function isIssueHumanExposed(
  db: DatabaseSync,
  issueId: string,
): boolean {
  const normId = issueId.trim().toUpperCase();
  if (!normId) return false;

  if (db.prepare(`SELECT 1 FROM issues WHERE id = ? AND (${ISSUE_DIRECT_EXPOSURE_SQL})`).get(normId)) return true;

  const syncHit = db
    .prepare(
      `SELECT 1 FROM sync_actions
       WHERE entity_id = ?
         AND ${SYNC_ACTION_EXPOSURE_SQL}
       LIMIT 1`,
    )
    .get(normId);
  if (syncHit) return true;

  const ownerSayHit = db
    .prepare(
      `SELECT 1 FROM inbox
       WHERE ref_id = ?
         AND kind = 'issue_say'
         AND (target_actor_id = 'user' OR ${ownerInboxSqlPredicate()})
       LIMIT 1`,
    )
    .get(normId);
  if (ownerSayHit) return true;

  const embedCandidates = db
    .prepare(
      `SELECT payload FROM inbox
       WHERE target_actor_id = 'user'
         AND instr(payload, '![[') > 0
         AND kind NOT IN (${NON_HUMAN_INBOX_KINDS_SQL})
         AND instr(UPPER(payload), ?) > 0`,
    )
    .all(`![[${normId}`) as Array<{ payload: string }>;
  for (const row of embedCandidates) {
    const text = extractInboxTextFromPayloadStr(row.payload);
    if (extractEmbeddedIssueIds(text).includes(normId)) {
      return true;
    }
  }

  return false;
}

/**
 * Batch-collects the subset of `candidateIssueIds` (or all issues when omitted)
 * that satisfy the strict front-stage human-exposure gate.
 */
export function collectHumanExposedIssueIds(
  db: DatabaseSync,
  candidateIssueIds?: ReadonlySet<string>,
): Set<string> {
  const exposed = new Set<string>();
  const want = (id: string): boolean => !candidateIssueIds || candidateIssueIds.has(id);

  // 1. Direct `issues` facts
  for (const raw of db.prepare(`SELECT id FROM issues WHERE ${ISSUE_DIRECT_EXPOSURE_SQL}`).iterate()) {
    const id = String((raw as { id: string }).id).toUpperCase();
    if (want(id)) exposed.add(id);
  }

  // 2. Historical `sync_actions` facts
  for (const raw of db
    .prepare(`SELECT DISTINCT entity_id FROM sync_actions WHERE ${SYNC_ACTION_EXPOSURE_SQL}`)
    .iterate()) {
    const id = String((raw as { entity_id: string }).entity_id).toUpperCase();
    if (want(id)) exposed.add(id);
  }

  // 3. Owner `issue_say` or outbound user `issue_say`
  for (const raw of db
    .prepare(
      `SELECT DISTINCT ref_id FROM inbox
       WHERE ref_id IS NOT NULL
         AND kind = 'issue_say'
         AND (target_actor_id = 'user' OR ${ownerInboxSqlPredicate()})`,
    )
    .iterate()) {
    const id = String((raw as { ref_id: string }).ref_id).toUpperCase();
    if (/^I\d+$/.test(id) && want(id)) exposed.add(id);
  }

  // 4. Outbound `inbox` (`target_actor_id = 'user'`) embedding `![[Ixxxx]]`
  for (const raw of db
    .prepare(
      `SELECT payload FROM inbox
       WHERE target_actor_id = 'user'
         AND kind NOT IN (${NON_HUMAN_INBOX_KINDS_SQL})
         AND instr(payload, '![[') > 0`,
    )
    .iterate()) {
    const text = extractInboxTextFromPayloadStr((raw as { payload: string }).payload);
    for (const embeddedId of extractEmbeddedIssueIds(text)) {
      if (want(embeddedId)) exposed.add(embeddedId);
    }
  }

  return exposed;
}

/**
 * Retroactively latches `human_exposed_at` on an issue's current front-stage deliverables
 * (`message_id NOT LIKE 'inbox:%' AND removed_from_source = 0`), preserving any earlier
 * latch timestamp via `COALESCE(human_exposed_at, ?)`.
 */
export function latchIssueFrontStageDeliverablesExposedInTx(
  db: DatabaseSync,
  issueId: string,
  exposedAt: number,
): number {
  const normId = issueId.trim().toUpperCase();
  if (!normId || !Number.isFinite(exposedAt) || exposedAt <= 0) return 0;
  const res = db
    .prepare(
      `UPDATE deliverables
       SET human_exposed_at = COALESCE(human_exposed_at, ?)
       WHERE source_kind = 'issue'
         AND source_id = ?
         AND message_id NOT LIKE 'inbox:%'
         AND removed_from_source = 0
         AND human_exposed_at IS NULL`,
    )
    .run(exposedAt, normId);
  return Number(res.changes ?? 0);
}

const deliverablesVersionHashColCache = new WeakMap<DatabaseSync, boolean>();

function hasDeliverablesVersionHashCol(db: DatabaseSync): boolean {
  const cached = deliverablesVersionHashColCache.get(db);
  if (cached !== undefined) return cached;
  let exists = false;
  try {
    const rows = db.prepare(`PRAGMA table_info(deliverables)`).all() as Array<{ name?: string }>;
    exists = rows.some((r) => r.name === 'version_hash');
  } catch {
    exists = false;
  }
  deliverablesVersionHashColCache.set(db, exists);
  return exists;
}

interface ExistingDeliverableRow {
  rowid: number;
  file_n: number;
  file_path: string;
  human_exposed_at: number | null;
  removed_from_source: number;
  at: number;
  content_mtime: number | null;
  content_hash: string | null;
  version_hash?: string | null;
}

export interface IssueDeliverableSyncResult {
  readonly count: number;
  readonly newOrUpdatedCount: number;
}

function allocateNextFileN(usedFileNs: Set<number>, startAt = 0): number {
  let candidate = startAt;
  while (usedFileNs.has(candidate)) {
    candidate += 1;
  }
  usedFileNs.add(candidate);
  return candidate;
}

function indexDeliverableRowInTx(
  db: DatabaseSync,
  row: {
    rowid: number;
    sourceKind: string;
    sourceId: string;
    fileN: number;
    filePath: string;
    fileName: string;
    fromActor: string;
    title: string;
    preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>;
    preExtractedBody?: PreExtractedDeliverableBody | null;
  },
): void {
  const hasPreExtracted =
    row.preExtractedBody !== undefined || Boolean(row.preExtractedBodies?.has(row.filePath));
  const resolvedPreExtracted =
    row.preExtractedBody !== undefined
      ? row.preExtractedBody
      : (row.preExtractedBodies?.get(row.filePath) ?? null);
  indexDeliverableInTx(db, {
    rowid: row.rowid,
    sourceKind: row.sourceKind,
    sourceId: row.sourceId,
    fileN: row.fileN,
    filePath: row.filePath,
    fileName: row.fileName,
    fromActor: row.fromActor,
    title: row.title,
    ...(hasPreExtracted ? { preExtractedBody: resolvedPreExtracted } : {}),
  });
}

function promoteCanonicalBodiesAfterRetireOrDeleteInTx(
  db: DatabaseSync,
  affectedPaths: ReadonlySet<string>,
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  retiredAt?: number,
): void {
  if (affectedPaths.size === 0) return;
  const stmtNextCanonical = db.prepare(
    `SELECT rowid, source_kind, source_id, file_n, file_path, file_name, from_actor, title, content_mtime, removed_from_source
     FROM deliverables
     WHERE file_path = ?
     ORDER BY removed_from_source ASC, rowid ASC LIMIT 1`,
  );
  const stmtRetiredWithBody = db.prepare(
    `SELECT rowid, source_kind, source_id, file_n, file_path, file_name, from_actor, title
     FROM deliverables
     WHERE file_path = ? AND removed_from_source = 1 AND content_mtime IS NOT NULL`,
  );
  const stmtClearRetiredMtime = db.prepare(
    `UPDATE deliverables SET content_mtime = NULL WHERE rowid = ?`,
  );
  interface DeliverableDbSyncRow {
    rowid: number;
    source_kind: string;
    source_id: string;
    file_n: number;
    file_path: string;
    file_name: string;
    from_actor: string;
    title: string;
  }
  const indexDbRow = (r: DeliverableDbSyncRow) => {
    indexDeliverableRowInTx(db, {
      rowid: Number(r.rowid),
      sourceKind: r.source_kind,
      sourceId: r.source_id,
      fileN: Number(r.file_n),
      filePath: r.file_path,
      fileName: r.file_name,
      fromActor: r.from_actor,
      title: r.title ?? '',
      preExtractedBodies,
    });
  };
  let stmtInvalidateTemporal: StatementSync | null | undefined;
  for (const fp of affectedPaths) {
    const next = stmtNextCanonical.get(fp) as
      | (DeliverableDbSyncRow & {
          content_mtime: number | null;
          removed_from_source: number;
        })
      | undefined;
    if (!next) continue;
    if (Number(next.removed_from_source) === 0) {
      if (next.content_mtime === null) {
        // Demote any retired rows that previously held the canonical 32 KiB FTS body
        // before promoting the surviving active row, preserving the single-body-per-path invariant.
        const retiredHolders = stmtRetiredWithBody.all(fp) as unknown as DeliverableDbSyncRow[];
        for (const retired of retiredHolders) {
          stmtClearRetiredMtime.run(Number(retired.rowid));
          indexDbRow(retired);
        }
        indexDbRow(next);
      }
    } else if (retiredAt !== undefined && retiredAt > 0) {
      if (stmtInvalidateTemporal === undefined) {
        try {
          stmtInvalidateTemporal = db.prepare(
            `UPDATE search_temporal
             SET invalid_at = COALESCE(invalid_at, ?), updated_at = ?
             WHERE entity_kind = 'deliverable' AND entity_id = ?`,
          );
        } catch {
          stmtInvalidateTemporal = null;
        }
      }
      stmtInvalidateTemporal?.run(retiredAt, retiredAt, fp);
    }
  }
}

/**
 * Non-destructively synchronizes front-stage `deliverables` rows for a single issue
 * (scanning both `body` and `meta.result`, stripping markdown code blocks first).
 *
 * - NEVER physically `DELETE`s previously human-exposed rows (`human_exposed_at IS NOT NULL`)
 *   and NEVER uses `INSERT OR REPLACE` (preserving stable `rowid` and monotonic `human_exposed_at`).
 * - Matches existing rows by `file_path` for incremental `UPDATE ... WHERE rowid = ?`.
 * - Marks disappeared exposed rows with `removed_from_source = 1` (preserving historical rows for
 *   audit/`includeInvalidated` while excluding them from default live RO search);
 *   cleans up disappeared pure unexposed draft rows (`human_exposed_at IS NULL`).
 */
export function syncIssueDeliverablesDetailedInTx(
  db: DatabaseSync,
  issue: {
    id: string;
    title: string;
    body: string;
    updatedAt: number;
    meta: Record<string, unknown> | string;
    rootId?: string;
  },
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  extractOpts?: ExtractLinksOptions,
  preHashedFiles?: ReadonlyMap<string, string | null>,
): IssueDeliverableSyncResult {
  const metaObj = typeof issue.meta === 'string' ? safeJson(issue.meta) : (issue.meta ?? {});
  const hasVersionHash = hasDeliverablesVersionHashCol(db);

  const existingRows = db
    .prepare(
      `SELECT rowid, file_n, file_path, human_exposed_at, removed_from_source, at, content_mtime, content_hash${hasVersionHash ? ', version_hash' : ''}
       FROM deliverables
       WHERE source_kind = 'issue' AND source_id = ? AND message_id NOT LIKE 'inbox:%'
       ORDER BY file_n ASC, rowid ASC`,
    )
    .all(issue.id) as unknown as ExistingDeliverableRow[];

  const existingPathSet = new Set(existingRows.map((row) => row.file_path));
  const mergedExtractOpts: ExtractLinksOptions =
    existingPathSet.size > 0
      ? {
          ...extractOpts,
          preserveExistingPaths: extractOpts?.preserveExistingPaths
            ? new Set([...extractOpts.preserveExistingPaths, ...existingPathSet])
            : existingPathSet,
        }
      : (extractOpts ?? {});
  const files = extractIssueLinks(issue.body ?? '', metaObj, mergedExtractOpts);

  const newPathSet = new Set(files.map((f) => f.path));
  const canonicalByPath = new Map<string, ExistingDeliverableRow>();
  const duplicateRows: ExistingDeliverableRow[] = [];

  for (const row of existingRows) {
    const prev = canonicalByPath.get(row.file_path);
    if (!prev) {
      canonicalByPath.set(row.file_path, row);
    } else if (prev.human_exposed_at === null && row.human_exposed_at !== null) {
      duplicateRows.push(prev);
      canonicalByPath.set(row.file_path, row);
    } else {
      duplicateRows.push(row);
    }
  }

  const usedFileNs = new Set<number>();
  const retiredOrDeletedPaths = new Set<string>();
  const stmtMarkRemoved = db.prepare(
    `UPDATE deliverables SET removed_from_source = 1 WHERE rowid = ?`,
  );
  const stmtDeleteRow = db.prepare(`DELETE FROM deliverables WHERE rowid = ?`);

  const retireRemovedRow = (row: ExistingDeliverableRow): void => {
    if (row.human_exposed_at !== null) {
      usedFileNs.add(Number(row.file_n));
      if (Number(row.removed_from_source) === 0) {
        stmtMarkRemoved.run(Number(row.rowid));
        retiredOrDeletedPaths.add(row.file_path);
      }
    } else {
      stmtDeleteRow.run(Number(row.rowid));
      retiredOrDeletedPaths.add(row.file_path);
    }
  };

  for (const row of duplicateRows) retireRemovedRow(row);
  for (const [filePath, row] of canonicalByPath) {
    if (newPathSet.has(filePath)) usedFileNs.add(Number(row.file_n));
    else retireRemovedRow(row);
  }

  promoteCanonicalBodiesAfterRetireOrDeleteInTx(
    db,
    retiredOrDeletedPaths,
    preExtractedBodies,
    issue.updatedAt,
  );
  if (files.length === 0) return { count: 0, newOrUpdatedCount: 0 };

  const alreadyLatched = existingRows.some((r) => r.human_exposed_at !== null);
  const needsExposureCheck = files.some((f) => {
    const existing = canonicalByPath.get(f.path);
    return !existing || existing.human_exposed_at === null;
  });
  const exposedAt =
    needsExposureCheck &&
    (alreadyLatched ||
      isIssueHumanExposed(db, issue.id))
      ? issue.updatedAt
      : null;

  const noteId =
    typeof metaObj.note === 'string' && metaObj.note.trim() ? metaObj.note.trim() : `body:${issue.id}`;
  const fromActor = issue.rootId ?? 'root';
  const title = issue.title ?? '';

  const stmtUpdate = db.prepare(
    hasVersionHash
      ? `UPDATE deliverables
         SET file_name = ?,
             file_format = ?,
             file_role = ?,
             message_id = ?,
             from_actor = ?,
             at = ?,
             title = ?,
             removed_from_source = 0,
             human_exposed_at = COALESCE(human_exposed_at, ?),
             version_hash = ?
         WHERE rowid = ?`
      : `UPDATE deliverables
         SET file_name = ?,
             file_format = ?,
             file_role = ?,
             message_id = ?,
             from_actor = ?,
             at = ?,
             title = ?,
             removed_from_source = 0,
             human_exposed_at = COALESCE(human_exposed_at, ?)
         WHERE rowid = ?`,
  );
  const stmtInsert = db.prepare(
    hasVersionHash
      ? `INSERT INTO deliverables
          (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source, version_hash)
         VALUES ('issue', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?)`
      : `INSERT INTO deliverables
          (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
         VALUES ('issue', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0)`,
  );

  let newOrUpdatedCount = 0;
  for (const f of files) {
    const existing = canonicalByPath.get(f.path);
    const nextVersionHash = preHashedFiles?.get(f.path) ?? null;
    let rowid: number;
    let fileN: number;
    if (existing) {
      rowid = Number(existing.rowid);
      fileN = Number(existing.file_n);
      const wasRemoved = Number(existing.removed_from_source) === 1;
      const prevVersionHash = hasVersionHash ? (existing.version_hash ?? null) : null;
      const contentChanged = Boolean(
        nextVersionHash !== null &&
          prevVersionHash !== null &&
          nextVersionHash !== prevVersionHash,
      );
      const isUpdated = wasRemoved || contentChanged;
      if (isUpdated) newOrUpdatedCount += 1;
      const existingAt = Number(existing.at ?? 0);
      const nextAt = isUpdated || existingAt <= 0 ? issue.updatedAt : existingAt;
      const storedVersionHash = nextVersionHash ?? prevVersionHash;
      if (hasVersionHash) {
        stmtUpdate.run(
          f.name, f.format, f.role, noteId, fromActor, nextAt, title, exposedAt, storedVersionHash, rowid,
        );
      } else {
        stmtUpdate.run(f.name, f.format, f.role, noteId, fromActor, nextAt, title, exposedAt, rowid);
      }
    } else {
      newOrUpdatedCount += 1;
      fileN = allocateNextFileN(usedFileNs, 0);
      const res = hasVersionHash
        ? stmtInsert.run(
            issue.id, fileN, f.path, f.name, f.format, f.role, noteId, fromActor, issue.updatedAt, title, exposedAt, nextVersionHash,
          )
        : stmtInsert.run(
            issue.id, fileN, f.path, f.name, f.format, f.role, noteId, fromActor, issue.updatedAt, title, exposedAt,
          );
      rowid = Number(res.lastInsertRowid);
    }
    indexDeliverableRowInTx(db, {
      rowid, sourceKind: 'issue', sourceId: issue.id, fileN,
      filePath: f.path, fileName: f.name, fromActor, title, preExtractedBodies,
    });
  }
  return { count: files.length, newOrUpdatedCount };
}

export function syncIssueDeliverablesInTx(
  db: DatabaseSync,
  issue: {
    id: string;
    title: string;
    body: string;
    updatedAt: number;
    meta: Record<string, unknown> | string;
    rootId?: string;
  },
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  extractOpts?: ExtractLinksOptions,
  preHashedFiles?: ReadonlyMap<string, string | null>,
): number {
  return syncIssueDeliverablesDetailedInTx(db, issue, preExtractedBodies, extractOpts, preHashedFiles).count;
}

export function upsertDeliverableNonDestructiveInTx(
  db: DatabaseSync,
  row: {
    sourceKind: string;
    sourceId: string;
    file: ExtractedLink;
    preferredFileN?: number;
    messageId: string;
    fromActor: string;
    at: number;
    fromFeed: number;
    title: string;
    humanExposedAt: number | null;
    preExtractedBody?: PreExtractedDeliverableBody | null;
    versionHash?: string | null;
  },
): void {
  const { file } = row;
  const preferredFileN = row.preferredFileN ?? file.n;
  const hasVersionHash = hasDeliverablesVersionHashCol(db);
  const existing = db
    .prepare(
      `SELECT rowid, file_n, at, removed_from_source${hasVersionHash ? ', version_hash' : ''}
       FROM deliverables
       WHERE source_kind = ? AND source_id = ? AND message_id = ? AND file_path = ?
       ORDER BY rowid ASC LIMIT 1`,
    )
    .get(row.sourceKind, row.sourceId, row.messageId, file.path) as
    | {
        rowid: number;
        file_n: number;
        at: number;
        removed_from_source?: number;
        version_hash?: string | null;
      }
    | undefined;

  let rowid: number;
  let fileN: number;
  const incomingHash = row.versionHash ?? null;
  if (existing) {
    rowid = Number(existing.rowid);
    fileN = Number(existing.file_n);
    const prevAt = Number(existing.at ?? 0);
    const wasRemoved = Number(existing.removed_from_source ?? 0) === 1;
    const prevHash = hasVersionHash ? (existing.version_hash ?? null) : null;
    const hashChanged = Boolean(
      incomingHash !== null && prevHash !== null && incomingHash !== prevHash,
    );
    const effectiveAt =
      wasRemoved || hashChanged || !Number.isFinite(prevAt) || prevAt <= 0 ? row.at : prevAt;
    const effectiveHash = incomingHash ?? prevHash;
    if (hasVersionHash) {
      db.prepare(
        `UPDATE deliverables
         SET file_name = ?,
             file_format = ?,
             file_role = ?,
             from_actor = ?,
             at = ?,
             from_feed = ?,
             title = ?,
             removed_from_source = 0,
             human_exposed_at = COALESCE(human_exposed_at, ?),
             version_hash = ?
         WHERE rowid = ?`,
      ).run(
        file.name,
        file.format,
        file.role,
        row.fromActor,
        effectiveAt,
        row.fromFeed,
        row.title,
        row.humanExposedAt,
        effectiveHash,
        rowid,
      );
    } else {
      db.prepare(
        `UPDATE deliverables
         SET file_name = ?,
             file_format = ?,
             file_role = ?,
             from_actor = ?,
             at = ?,
             from_feed = ?,
             title = ?,
             removed_from_source = 0,
             human_exposed_at = COALESCE(human_exposed_at, ?)
         WHERE rowid = ?`,
      ).run(
        file.name,
        file.format,
        file.role,
        row.fromActor,
        effectiveAt,
        row.fromFeed,
        row.title,
        row.humanExposedAt,
        rowid,
      );
    }
  } else {
    const usedNs = new Set(
      (
        db
          .prepare(`SELECT file_n FROM deliverables WHERE source_kind = ? AND source_id = ?`)
          .all(row.sourceKind, row.sourceId) as Array<{ file_n: number }>
      ).map((r) => Number(r.file_n)),
    );
    fileN = allocateNextFileN(usedNs, preferredFileN);
    const res = hasVersionHash
      ? db
          .prepare(
            `INSERT INTO deliverables
              (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source, version_hash)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
          )
          .run(
            row.sourceKind, row.sourceId, fileN, file.path, file.name, file.format, file.role,
            row.messageId, row.fromActor, row.at, row.fromFeed, row.title, row.humanExposedAt, incomingHash,
          )
      : db
          .prepare(
            `INSERT INTO deliverables
              (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          )
          .run(
            row.sourceKind, row.sourceId, fileN, file.path, file.name, file.format, file.role,
            row.messageId, row.fromActor, row.at, row.fromFeed, row.title, row.humanExposedAt,
          );
    rowid = Number(res.lastInsertRowid);
  }
  indexDeliverableRowInTx(db, {
    rowid, sourceKind: row.sourceKind, sourceId: row.sourceId, fileN,
    filePath: file.path, fileName: file.name, fromActor: row.fromActor, title: row.title,
    ...(row.preExtractedBody !== undefined ? { preExtractedBody: row.preExtractedBody } : {}),
  });
}

export function syncInboxDeliverablesDetailedInTx(
  db: DatabaseSync,
  item: {
    seq: number;
    senderId: string;
    targetActorId: string;
    kind: string;
    refId: string | null;
    text: string;
    createdAt: number;
    rootId?: string;
  },
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  extractOpts?: ExtractLinksOptions,
  preHashedFiles?: ReadonlyMap<string, string | null>,
): IssueDeliverableSyncResult {
  const isUserReport = item.targetActorId === 'user' && !isSyntheticInboxKind(item.kind);
  const isIssueCloseEvent =
    item.kind === 'issue.closed' &&
    item.targetActorId === 'user' &&
    Boolean(item.refId && /^I\d+$/i.test(item.refId));
  const isIssueComment =
    (item.kind === 'issue_say' || isIssueCloseEvent) &&
    Boolean(item.refId && /^I\d+$/i.test(item.refId));
  if (!isUserReport && !isIssueComment) return { count: 0, newOrUpdatedCount: 0 };

  const isOwnerMsg = isOwnerInboxMessage({ senderId: item.senderId, kind: item.kind });
  const isHumanExposedComment = isIssueComment && (item.targetActorId === 'user' || isOwnerMsg);

  // Retroactive front-stage exposure latching (even if message contains no file links)
  if (isUserReport && item.text && item.text.includes('![[')) {
    for (const embeddedIssueId of extractEmbeddedIssueIds(item.text)) {
      latchIssueFrontStageDeliverablesExposedInTx(db, embeddedIssueId, item.createdAt);
    }
  }
  if (isHumanExposedComment && item.refId) {
    latchIssueFrontStageDeliverablesExposedInTx(db, item.refId.toUpperCase(), item.createdAt);
  }

  if (!item.text || !item.text.includes('[[')) return { count: 0, newOrUpdatedCount: 0 };
  const files = extractLinks(item.text, extractOpts);
  if (files.length === 0) return { count: 0, newOrUpdatedCount: 0 };

  const from = item.senderId === 'root' ? (item.rootId ?? 'root') : item.senderId;
  const title = firstLine(item.text, 80) ?? '';
  let indexed = 0;
  let newOrUpdatedCount = 0;

  if (isUserReport) {
    for (const file of files) {
      upsertDeliverableNonDestructiveInTx(db, {
        sourceKind: 'inbox',
        sourceId: String(item.seq),
        file,
        messageId: `inbox:${item.seq}`,
        fromActor: from,
        at: item.createdAt,
        fromFeed: 1,
        title,
        humanExposedAt: item.createdAt,
        versionHash: preHashedFiles?.get(file.path) ?? null,
        ...(preExtractedBodies?.has(file.path)
          ? { preExtractedBody: preExtractedBodies.get(file.path) ?? null }
          : {}),
      });
      indexed += 1;
    }
  }
  if (isIssueComment && item.refId) {
    const issueId = item.refId.toUpperCase();
    const issueRow = db
      .prepare(`SELECT title FROM issues WHERE id = ?`)
      .get(issueId) as { title?: string } | undefined;
    const baseN = 10_000 + item.seq * 1000;
    const commentExposedAt = isHumanExposedComment ? item.createdAt : null;
    const hasVersionHash = hasDeliverablesVersionHashCol(db);
    const stmtExistingIssueDeliverable = isIssueCloseEvent
      ? db.prepare(
          `SELECT at${hasVersionHash ? ', version_hash' : ''}
           FROM deliverables
           WHERE source_kind = 'issue'
             AND source_id = ?
             AND file_path = ?
             AND removed_from_source = 0
           ORDER BY at DESC, rowid DESC
           LIMIT 1`,
        )
      : null;

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]!;
      const nextVersionHash = preHashedFiles?.get(file.path) ?? null;
      let effectiveAt = item.createdAt;
      let countsAsNewOrUpdated = true;
      if (stmtExistingIssueDeliverable) {
        const existingIssueRow = stmtExistingIssueDeliverable.get(issueId, file.path) as
          | { at?: number; version_hash?: string | null }
          | undefined;
        if (existingIssueRow) {
          const prevHash = hasVersionHash ? (existingIssueRow.version_hash ?? null) : null;
          const hashChanged = Boolean(
            nextVersionHash !== null && prevHash !== null && nextVersionHash !== prevHash,
          );
          if (!hashChanged) {
            const existingAt = Number(existingIssueRow.at ?? 0);
            if (Number.isFinite(existingAt) && existingAt > 0) {
              effectiveAt = existingAt;
            }
            countsAsNewOrUpdated = false;
          }
        }
      }
      if (countsAsNewOrUpdated) newOrUpdatedCount += 1;
      upsertDeliverableNonDestructiveInTx(db, {
        sourceKind: 'issue',
        sourceId: issueId,
        file,
        preferredFileN: baseN + i,
        messageId: `inbox:${item.seq}`,
        fromActor: from,
        at: effectiveAt,
        fromFeed: 0,
        title: issueRow?.title ?? title,
        humanExposedAt: commentExposedAt,
        versionHash: nextVersionHash,
        ...(preExtractedBodies?.has(file.path)
          ? { preExtractedBody: preExtractedBodies.get(file.path) ?? null }
          : {}),
      });
      indexed += 1;
    }
  }
  return { count: indexed, newOrUpdatedCount };
}

export function syncInboxDeliverablesInTx(
  db: DatabaseSync,
  item: {
    seq: number;
    senderId: string;
    targetActorId: string;
    kind: string;
    refId: string | null;
    text: string;
    createdAt: number;
    rootId?: string;
  },
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  extractOpts?: ExtractLinksOptions,
  preHashedFiles?: ReadonlyMap<string, string | null>,
): number {
  return syncInboxDeliverablesDetailedInTx(
    db,
    item,
    preExtractedBodies,
    extractOpts,
    preHashedFiles,
  ).count;
}

/**
 * Populates missing `deliverables.version_hash` baseline digests and refreshes existing local
 * files larger than 32 MiB (migrating legacy head-only digests to head+tail digests) from disk
 * without mutating `deliverables.at`, so the very first post-upgrade real edit triggers change
 * detection while no-op updates remain quiet.
 */
export function seedMissingDeliverableVersionHashes(
  raw: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (!hasTable(raw, 'deliverables')) return 0;
  const delivCols = new Set(
    (raw.prepare('PRAGMA table_info(deliverables)').all() as Array<{ name: string }>).map(
      (r) => r.name,
    ),
  );
  if (!delivCols.has('version_hash')) return 0;
  const removedFilter = delivCols.has('removed_from_source') ? 'AND removed_from_source = 0' : '';
  const nullRows = raw
    .prepare(
      `SELECT DISTINCT file_path
       FROM deliverables
       WHERE version_hash IS NULL
         ${removedFilter}`,
    )
    .all() as Array<{ file_path: string }>;
  const existingRows = raw
    .prepare(
      `SELECT DISTINCT file_path
       FROM deliverables
       WHERE version_hash IS NOT NULL
         AND version_hash NOT LIKE '${DELIVERABLE_VERSION_HASH_HEAD_TAIL_PREFIX}%'
         ${removedFilter}`,
    )
    .all() as Array<{ file_path: string }>;

  const nullPaths = nullRows
    .map((r) => r.file_path)
    .filter((fp): fp is string => typeof fp === 'string' && fp.length > 0);
  const existingPaths = existingRows
    .map((r) => r.file_path)
    .filter((fp): fp is string => typeof fp === 'string' && fp.length > 0);
  if (nullPaths.length === 0 && existingPaths.length === 0) return 0;

  const nullUpdates: Array<[string, string]> = [];
  if (nullPaths.length > 0) {
    const hashed = preHashDeliverableFilesForPaths(nullPaths, { db: raw, env });
    for (const [fp, digest] of hashed) {
      if (digest !== null) nullUpdates.push([digest, fp]);
    }
  }

  const oversizedUpdates: Array<[string, string, string]> = [];
  if (existingPaths.length > 0) {
    const migrations = preHashOversizedDeliverableMigrationForPaths(existingPaths, { db: raw, env });
    for (const [fp, info] of migrations) {
      if (info !== null) {
        oversizedUpdates.push([info.current, fp, info.legacyHeadOnly]);
      }
    }
  }
  if (nullUpdates.length === 0 && oversizedUpdates.length === 0) return 0;

  const apply = (): number => {
    let updated = 0;
    if (nullUpdates.length > 0) {
      const stmtNull = raw.prepare(
        `UPDATE deliverables
         SET version_hash = ?
         WHERE file_path = ?
           AND version_hash IS NULL
           ${removedFilter}`,
      );
      for (const [digest, fp] of nullUpdates) {
        updated += Number(stmtNull.run(digest, fp).changes ?? 0);
      }
    }
    if (oversizedUpdates.length > 0) {
      const stmtOversized = raw.prepare(
        `UPDATE deliverables
         SET version_hash = ?
         WHERE file_path = ?
           AND version_hash IN (?)
           ${removedFilter}`,
      );
      for (const [current, fp, legacyHeadOnly] of oversizedUpdates) {
        updated += Number(stmtOversized.run(current, fp, legacyHeadOnly).changes ?? 0);
      }
    }
    return updated;
  };
  if (raw.isTransaction) return apply();
  raw.exec('BEGIN IMMEDIATE');
  try {
    const updated = apply();
    raw.exec('COMMIT');
    return updated;
  } catch (err) {
    try { raw.exec('ROLLBACK'); } catch { /* preserve original error */ }
    throw err;
  }
}

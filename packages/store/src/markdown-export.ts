import type { DatabaseSync } from 'node:sqlite';
import { isRelativeDeliverablePath, isSecretKeyName, redactSecrets } from '../../platform/src/index.ts';
import { hasTable, hasTableColumn, parseJsonObject } from './db.ts';
import { extractInboxPayloadBody } from './queries.ts';
import { queryIssueDetail } from './queries-issues.ts';

export interface MarkdownExportOptions { issueId?: string | null; }

const MAIN_CHAT_EXCLUDED_KINDS_SQL = [
  'timer',
  'alarm',
  'idle_sweep',
  'wait.satisfied',
  'issue.read',
  'issue.request',
  'settings.update',
  'dream',
  'compact',
  'memory.changed',
  'drain',
  'seen',
].map((kind) => `'${kind}'`).join(',');

const ISSUE_DISCUSSION_KINDS_SQL = [
  'issue_say',
  'issue.comment',
  'issue.request',
  'issue.approved',
  'issue.rejected',
  'issue.closed',
  'deliverable_reply',
].map((kind) => `'${kind}'`).join(',');

const ISSUE_REF_ID_RE = /^I\d+$/i;
const INBOX_REF_ID_RE = /^inbox:(?:[^:\s]+:)?\d+$/i;

const NON_CC_PAYLOAD_SQL = `(NOT json_valid(payload) OR COALESCE(json_extract(payload, '$.cc'), 0) != 1)`;

const COOKIE_ATTR_NAMES = new Set([
  'samesite', 'httponly', 'secure', 'partitioned', 'path', 'domain', 'max-age', 'expires', 'priority',
]);

const BENIGN_CREDENTIAL_VALUES = new Set([
  'none', 'null', 'true', 'false', 'unset', 'required', 'optional', 'present', 'missing',
  'configured', 'enabled', 'disabled', 'failed', 'denied', 'rejected', 'expired', 'invalid',
  'valid', 'ok', 'passed', 'pending', 'header', 'headers', 'scheme', 'flow', 'mode', 'type',
  'token', 'tokens', 'auth', 'authentication', 'authorization', 'credentials', 'credential',
  'for', 'is', 'are', 'was', 'not', 'to', 'of', 'in', 'on', 'by', 'with', 'via', 'and', 'or', 'the', 'a', 'an',
]);

const REDACTED_MARKER_RE = /^\[REDACTED(?:_[A-Z0-9_]+)?\]$/i;
const SMALL_NUMBER_RE = /^-?\d{1,7}(?:\.\d+)?$/;
const EXTRA_SK_SECRET_RE = new RegExp(
  `(?<![A-Za-z0-9_-])(?:${['sk', '-or', '-v1', '-'].join('')}[A-Za-z0-9]{16,}|${['sk', '_', '(?:live|test)', '_'].join('')}[A-Za-z0-9]{16,})(?![A-Za-z0-9_-])`,
  'g',
);
const AUTH_HEADER_RE =
  /(?<![A-Za-z0-9_-])((?:proxy-)?authorization["']?[ \t]*[:=][ \t]*)(?:(basic|bearer|token|apikey|api-key)[ \t]+)?("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|\[REDACTED\]|[^\s'",;|<>()[\]{}]+)/gi;
const BEARER_TOKEN_RE = /(?<![A-Za-z0-9_-])(bearer[ \t]+)([^\s'",;|<>()[\]{}]+)/gi;
const BASIC_CREDENTIAL_RE = /(?<![A-Za-z0-9_-])(basic[ \t]+)([A-Za-z0-9+/]+={0,2})(?![A-Za-z0-9+/=_-])/gi;
const COOKIE_ITEM = `(?:[A-Za-z0-9_.-]+=(?:"(?:[^"\\\\\\r\\n]|\\\\.)*"|[^;\\s|"'<>]+)|[^\\s'",;|<>()[\\]{}]+)`;
const COOKIE_HEADER_RE = new RegExp(
  `(?<![A-Za-z0-9_-])((?:set-)?cookie["']?[ \\t]*[:=][ \\t]*)("(?:[^"\\\\\\r\\n]|\\\\.)*"|'(?:[^'\\\\\\r\\n]|\\\\.)*'|${COOKIE_ITEM}(?:[ \\t]*;[ \\t]*${COOKIE_ITEM})*)`,
  'gi',
);
const SPACED_API_KEY_RE =
  /(?<![A-Za-z0-9_-])(api[ \t]+key["']?[ \t]*[:=][ \t]*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s'",;|<>()[\]{}]+)/gi;
const STRICT_NUMERIC_CREDENTIAL_RE =
  /(?<![A-Za-z0-9_-])((?:(?:access|auth|refresh|api|bearer|oauth|session)[-_]?token|api[-_]?key)["']?[ \t]*[:=][ \t]*|token["']?[ \t]*=[ \t]*)(\d{1,7})(?=$|[\s'",;|<>()[\]{}])/gi;
const SESSION_ID_SECRET_RE =
  /(?<![A-Za-z0-9_-])(_*session[-_]?id["']?[ \t]*[:=][ \t]*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s'",;|<>()[\]{}`]+)/gi;
const UNDERSCORE_ENV_SECRET_RE =
  /(?<![A-Za-z0-9_-])((?:["'])?(_+[A-Za-z][A-Za-z0-9_-]*[A-Za-z0-9])(?:["'])?[ \t]*([=:])(?!\/\/)[ \t]*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|\$\{[^}\r\n]+\}|\{\{[^}\r\n]+\}\}|<[^>\r\n]+>|\[REDACTED[^\]]*\]|[^\s'",;&#|<>()[\]{}`]+)/g;
const ENV_PLACEHOLDER_VALUE_RE =
  /^(?:\[REDACTED(?::[^\]]+|_[A-Z0-9_]+)?\]|•{3,}|\*{3,}|<[^<>]{1,64}>|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\{\{[^{}]{1,64}\}\})$/i;
const EMBEDDED_DELIVERABLE_RE = /!\[\[(deliverables[\\/][^\]\n|#]+)((?:[#|][^\]\n]*)?)\]\]/g;

function unquoteValue(raw: string): string {
  if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function redactPreservingQuotes(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) return '"[REDACTED]"';
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) return "'[REDACTED]'";
  return '[REDACTED]';
}

function isBasicCredential(encoded: string): boolean {
  if (encoded.length < 4 || encoded.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
  if (/^[A-Z]?[a-z]+$/.test(encoded)) return false;
  const buf = Buffer.from(encoded, 'base64');
  if (buf.toString('base64') !== encoded) return false;
  const decoded = buf.toString('utf8');
  if (!Buffer.from(decoded, 'utf8').equals(buf)) return false;
  if (/[\x00-\x1f\x7f]/.test(decoded)) return false;
  const colon = decoded.indexOf(':');
  if (colon < 0) return false;
  return (colon > 0 && colon < decoded.length - 1) || encoded.length >= 8;
}

function redactCookieValueList(rawList: string): { changed: boolean; value: string } {
  let changed = false;
  const parts = rawList.split(/([ \t]*;[ \t]*)/);
  for (let i = 0; i < parts.length; i += 2) {
    const item = parts[i]!;
    if (!item) continue;
    const eq = item.indexOf('=');
    if (eq > 0) {
      const name = item.slice(0, eq).trim();
      const val = item.slice(eq + 1);
      if (COOKIE_ATTR_NAMES.has(name.toLowerCase())) continue;
      const unquoted = unquoteValue(val).trim();
      if (!unquoted || REDACTED_MARKER_RE.test(unquoted)) continue;
      parts[i] = `${item.slice(0, eq + 1)}${redactPreservingQuotes(val)}`;
      changed = true;
    } else {
      const normalized = item.replace(/[.,]+$/, '').toLowerCase();
      if (COOKIE_ATTR_NAMES.has(normalized) || BENIGN_CREDENTIAL_VALUES.has(normalized) || REDACTED_MARKER_RE.test(item)) {
        continue;
      }
      parts[i] = '[REDACTED]';
      changed = true;
    }
  }
  return { changed, value: changed ? parts.join('') : rawList };
}

function redactTextStrict(value: string): string {
  return redactSecrets(value)
    .replace(EXTRA_SK_SECRET_RE, '[REDACTED]')
    .replace(AUTH_HEADER_RE, (match, prefix: string, scheme: string | undefined, rawVal: string) => {
      const unquoted = unquoteValue(rawVal).trim();
      if (!unquoted || REDACTED_MARKER_RE.test(unquoted) || BENIGN_CREDENTIAL_VALUES.has(unquoted.toLowerCase())) {
        return match;
      }
      const redacted = redactPreservingQuotes(rawVal);
      return scheme ? `${prefix}${scheme} ${redacted}` : `${prefix}${redacted}`;
    })
    .replace(BEARER_TOKEN_RE, (match, prefix: string, token: string) => {
      if (REDACTED_MARKER_RE.test(token) || BENIGN_CREDENTIAL_VALUES.has(token.toLowerCase())) return match;
      if (token.length < 10 && /^[a-z]+$/.test(token)) return match;
      return `${prefix}[REDACTED]`;
    })
    .replace(BASIC_CREDENTIAL_RE, (match, prefix: string, encoded: string) =>
      isBasicCredential(encoded) ? `${prefix}[REDACTED]` : match)
    .replace(COOKIE_HEADER_RE, (match, prefix: string, rawVal: string) => {
      const quote =
        rawVal.length >= 2 && ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'")))
          ? rawVal[0]!
          : '';
      const inner = quote ? rawVal.slice(1, -1) : rawVal;
      const result = redactCookieValueList(inner);
      if (!result.changed) return match;
      return `${prefix}${quote}${result.value}${quote}`;
    })
    .replace(SPACED_API_KEY_RE, (match, prefix: string, rawVal: string) => {
      const unquoted = unquoteValue(rawVal).trim();
      if (!unquoted || REDACTED_MARKER_RE.test(unquoted) || BENIGN_CREDENTIAL_VALUES.has(unquoted.toLowerCase())) {
        return match;
      }
      return `${prefix}${redactPreservingQuotes(rawVal)}`;
    })
    .replace(STRICT_NUMERIC_CREDENTIAL_RE, (_, prefix: string) => `${prefix}[REDACTED]`)
    .replace(SESSION_ID_SECRET_RE, (match, prefix: string, rawVal: string) => {
      const unquoted = unquoteValue(rawVal).trim();
      if (
        unquoted.length < 12 ||
        SMALL_NUMBER_RE.test(unquoted) ||
        REDACTED_MARKER_RE.test(unquoted) ||
        BENIGN_CREDENTIAL_VALUES.has(unquoted.toLowerCase())
      ) {
        return match;
      }
      return `${prefix}${redactPreservingQuotes(rawVal)}`;
    })
    .replace(UNDERSCORE_ENV_SECRET_RE, (match, prefix: string, key: string, sep: string, rawVal: string) => {
      if (!isSecretKeyName(key)) return match;
      const unquoted = unquoteValue(rawVal).trim();
      if (
        !unquoted ||
        ENV_PLACEHOLDER_VALUE_RE.test(unquoted) ||
        BENIGN_CREDENTIAL_VALUES.has(unquoted.toLowerCase()) ||
        /^-\d+$/.test(unquoted)
      ) {
        return match;
      }
      const lowerWords = key.replace(/^_+/, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      const isPin = lowerWords.length > 0 && lowerWords[lowerWords.length - 1] === 'pin';
      if (isPin && !/^\d{4,12}$/.test(unquoted)) return match;
      const isBareToken = lowerWords.length === 1 && lowerWords[0] === 'token';
      if (isBareToken && sep === ':' && SMALL_NUMBER_RE.test(unquoted)) return match;
      return `${prefix}${redactPreservingQuotes(rawVal)}`;
    });
}

function redactExportText(value: string, preserveDeliverableRefs = false): string {
  if (/^\s*\/etc\/leaf(?:\/\S*)?\s*$/i.test(value)) return '[REDACTED]';
  if (!preserveDeliverableRefs || (!value.includes('![[deliverables/') && !value.includes('![[deliverables\\'))) {
    return redactTextStrict(value);
  }
  let pos = 0;
  let out = '';
  for (const match of value.matchAll(EMBEDDED_DELIVERABLE_RE)) {
    const target = match[1]!;
    const suffix = match[2] ?? '';
    const file = target.trim();
    if (!isRelativeDeliverablePath(file)) continue;
    const start = match.index;
    const end = start + match[0].length;
    out += redactTextStrict(value.slice(pos, start));
    out += '![[' + target + (suffix ? redactTextStrict(suffix) : '') + ']]';
    pos = end;
  }
  return pos === 0 ? redactTextStrict(value) : out + redactTextStrict(value.slice(pos));
}

function formatAt(value: unknown): string {
  const ms = typeof value === 'number' && Number.isFinite(value) ? value : Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return '未知时间';
  return new Date(ms).toISOString();
}

function fence(text: string): string { return text.replace(/```/g, '``\\`'); }

function anchor(seq: number, targetActorId: string): string {
  const target = targetActorId.trim();
  return target ? `inbox:${target}:${seq}` : `inbox:${seq}`;
}

function extractMarkdownRowText(rawPayload: unknown): string {
  const raw = typeof rawPayload === 'string' ? rawPayload : '';
  const payload = parseJsonObject(raw);
  let emptyFallback: string | null = null;
  for (const field of ['text', 'summary', 'note', 'body', 'goal', 'message'] as const) {
    const val = payload[field];
    if (typeof val === 'string') {
      if (val.trim()) return val;
      if (emptyFallback === null) emptyFallback = val;
    }
  }
  if (emptyFallback !== null) return emptyFallback;
  return extractInboxPayloadBody(raw);
}

interface MarkdownInboxRow {
  seq: number;
  sender_id: string;
  target_actor_id: string;
  kind: string;
  ref_id?: string | null;
  payload: string;
  created_at: number;
}

interface MarkdownIssueRow {
  id: string;
  title: string;
  body: string;
  status: string;
}

interface MarkdownDeliverableRow {
  source_id?: string;
  file_path: string;
  file_name: string;
  title: string;
}

// Issue references historically arrived with case and a small amount of
// surrounding whitespace variation. Expand those bounded spellings in JS so
// SQLite can use the existing ref/source indexes instead of applying TRIM/UPPER
// to every row in the table.
function issueReferenceKeys(issueId: string): string[] {
  const trimmed = issueId.trim();
  const variants = [...new Set([trimmed, trimmed.toUpperCase(), trimmed.toLowerCase()])];
  const keys = new Set<string>();
  for (const value of variants) {
    keys.add(value);
    keys.add(` ${value}`);
    keys.add(`${value} `);
    keys.add(` ${value} `);
  }
  return [...keys];
}

function isIssueRefId(refId: string, knownIssueKeys: ReadonlySet<string>): boolean {
  const trimmed = refId.trim();
  if (!trimmed) return false;
  return knownIssueKeys.has(trimmed.toUpperCase()) || ISSUE_REF_ID_RE.test(trimmed);
}

function formatInlineCode(value: string): string {
  const singleLine = value.replace(/[\r\n]+/g, ' ').trim();
  const longestRun = Math.max(0, ...[...singleLine.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = '`'.repeat(longestRun + 1);
  const needsPadding = singleLine.startsWith('`') || singleLine.endsWith('`');
  return needsPadding ? `${ticks} ${singleLine} ${ticks}` : `${ticks}${singleLine}${ticks}`;
}

function safeDeliverablePathText(rawPath: string): string {
  return isRelativeDeliverablePath(rawPath) ? rawPath : redactExportText(rawPath);
}

function formatInboxEntryMeta(row: MarkdownInboxRow, scopeIssueId?: string | null): string | null {
  const kind = String(row.kind ?? '').trim().toLowerCase();
  const payload = parseJsonObject(typeof row.payload === 'string' ? row.payload : '');
  const source = typeof payload.source === 'string' ? payload.source.trim().toLowerCase() : '';
  const rawDeliverablePath =
    (typeof payload.deliverablePath === 'string' && payload.deliverablePath.trim()) ||
    (typeof payload.file === 'string' && payload.file.trim()) ||
    '';
  const rawAbout = typeof payload.about === 'string' ? payload.about.trim() : '';
  const rawRefId = typeof row.ref_id === 'string' ? row.ref_id.trim() : '';

  const isDeliverableReply = kind === 'deliverable_reply' || source === 'deliverable_page_reply';
  const isMainInboxReply = (kind === 'user_message' || kind === 'user') && INBOX_REF_ID_RE.test(rawRefId);
  if (!isDeliverableReply && !isMainInboxReply) return null;

  const scopeUpper = scopeIssueId?.trim().toUpperCase() || null;
  let replyRef = rawAbout || rawRefId;
  if (replyRef && scopeUpper && replyRef.toUpperCase() === scopeUpper) {
    replyRef = '';
  }
  if (replyRef && rawDeliverablePath && replyRef === rawDeliverablePath) {
    replyRef = '';
  }

  const parts: string[] = [];
  if (replyRef) {
    parts.push(`回复目标：${formatInlineCode(safeDeliverablePathText(replyRef))}`);
  }
  if (rawDeliverablePath) {
    parts.push(`交付物：${formatInlineCode(safeDeliverablePathText(rawDeliverablePath))}`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function appendInboxEntries(
  lines: string[],
  rows: readonly MarkdownInboxRow[],
  headingPrefix: string,
  scopeIssueId?: string | null,
): void {
  for (const row of rows) {
    const sender = String(row.sender_id ?? '');
    const target = String(row.target_actor_id ?? '');
    const body = redactExportText(extractMarkdownRowText(row.payload), true);
    const meta = formatInboxEntryMeta(row, scopeIssueId);
    lines.push(`${headingPrefix} ${formatAt(row.created_at)} · ${sender} · [${anchor(Number(row.seq), target)}]`, '');
    if (meta) lines.push(meta, '');
    lines.push(fence(body), '');
  }
}

function appendDeliverables(lines: string[], deliverables: readonly MarkdownDeliverableRow[], headingPrefix: string): void {
  if (deliverables.length === 0) return;
  lines.push(`${headingPrefix} 交付物`, '');
  for (const item of deliverables) {
    const rawTitle = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : '';
    const rawFileName = typeof item.file_name === 'string' && item.file_name.trim() ? item.file_name.trim() : '';
    const rawFilePath = typeof item.file_path === 'string' && item.file_path.trim() ? item.file_path.trim() : rawFileName;
    const isPortableDeliverable = isRelativeDeliverablePath(rawFilePath);
    const safePath = isPortableDeliverable ? rawFilePath : redactExportText(rawFilePath);
    const labelSource = rawTitle || rawFileName || rawFilePath;
    const safeLabel =
      !rawTitle && isPortableDeliverable && labelSource === rawFileName
        ? rawFileName
        : redactExportText(labelSource);
    lines.push(`- [${safeLabel}](${safePath})`);
  }
  lines.push('');
}

function appendIssueSection(
  lines: string[],
  issue: MarkdownIssueRow,
  replies: readonly MarkdownInboxRow[],
  deliverables: readonly MarkdownDeliverableRow[],
  issueHeading: string,
  childHeading: string,
): void {
  const title = redactExportText(String(issue.title ?? ''));
  const status = redactExportText(String(issue.status ?? ''));
  const body = redactExportText(String(issue.body ?? ''), true);
  lines.push(`${issueHeading} ${issue.id} · ${title}`, '', `状态：${status}`, '', body, '');
  appendInboxEntries(lines, replies, childHeading, issue.id);
  appendDeliverables(lines, deliverables, childHeading);
}

/** Render existing workspace records as readable Markdown without changing the schema. */
export function exportWorkspaceMarkdown(db: DatabaseSync, options: MarkdownExportOptions = {}): string {
  const rawIssueId = options.issueId?.trim() || null;
  const lines: string[] = ['# Leaf 对话记录', '', `导出时间：${new Date().toISOString()}`, ''];
  const hasDeliverables = hasTable(db, 'deliverables');
  const deliverablesNotRemovedClause =
    hasDeliverables && hasTableColumn(db, 'deliverables', 'removed_from_source')
      ? 'AND COALESCE(removed_from_source, 0) = 0'
      : '';

  if (rawIssueId) {
    const issue =
      queryIssueDetail(db, rawIssueId, 0) ??
      (/^i\d+$/i.test(rawIssueId) && rawIssueId.toUpperCase() !== rawIssueId
        ? queryIssueDetail(db, rawIssueId.toUpperCase(), 0)
        : null);
    if (!issue) throw new Error(`Issue not found: ${rawIssueId}`);
    const resolvedIssueId = String(issue.id);
    const referenceKeys = issueReferenceKeys(resolvedIssueId);
    const referencePlaceholders = referenceKeys.map(() => '?').join(',');
    const replies = db.prepare(
      `SELECT seq, sender_id, target_actor_id, kind, ref_id, payload, created_at
       FROM inbox
       WHERE ref_id IN (${referencePlaceholders})
         AND LOWER(TRIM(COALESCE(kind, ''))) IN (${ISSUE_DISCUSSION_KINDS_SQL})
         AND ${NON_CC_PAYLOAD_SQL}
       ORDER BY seq ASC`,
    ).all(...referenceKeys) as unknown as MarkdownInboxRow[];
    const deliverables = hasDeliverables
      ? (db.prepare(
          `SELECT file_path, file_name, title
           FROM deliverables
           WHERE source_kind = 'issue' AND source_id IN (${referencePlaceholders})
             ${deliverablesNotRemovedClause}
           ORDER BY file_n ASC`,
        ).all(...referenceKeys) as unknown as MarkdownDeliverableRow[])
      : [];
    appendIssueSection(
      lines,
      {
        id: resolvedIssueId,
        title: String(issue.title ?? ''),
        body: String(issue.body ?? ''),
        status: String(issue.status ?? ''),
      },
      replies,
      deliverables,
      '##',
      '###',
    );
  } else {
    const issues = hasTable(db, 'issues')
      ? (db.prepare(`SELECT id, title, body, status FROM issues ORDER BY num ASC, id ASC`).all() as unknown as MarkdownIssueRow[])
      : [];
    const knownIssueKeys = new Set(issues.map((issue) => issue.id.trim().toUpperCase()));

    lines.push('## 主对话', '');
    const rawMainRows = db.prepare(
      `SELECT seq, sender_id, target_actor_id, kind, ref_id, payload, created_at
       FROM inbox
       WHERE (
         (
           (ref_id IS NULL OR TRIM(ref_id) = '')
           AND LOWER(TRIM(COALESCE(kind, ''))) NOT IN (${MAIN_CHAT_EXCLUDED_KINDS_SQL})
         )
         OR LOWER(TRIM(COALESCE(kind, ''))) = 'deliverable_reply'
         OR (
           LOWER(TRIM(COALESCE(kind, ''))) IN ('user_message', 'user')
           AND LOWER(TRIM(COALESCE(ref_id, ''))) LIKE 'inbox:%'
         )
       )
         AND ${NON_CC_PAYLOAD_SQL}
       ORDER BY seq ASC`,
    ).all() as unknown as MarkdownInboxRow[];
    const mainRows = rawMainRows.filter((row) => {
      const refId = String(row.ref_id ?? '').trim();
      if (!refId) return true;
      const kind = String(row.kind ?? '').trim().toLowerCase();
      if (kind === 'deliverable_reply') return !isIssueRefId(refId, knownIssueKeys);
      if (kind === 'user_message' || kind === 'user') return INBOX_REF_ID_RE.test(refId);
      return false;
    });
    appendInboxEntries(lines, mainRows, '###');

    const allIssueReplies = db.prepare(
      `SELECT seq, sender_id, target_actor_id, kind, ref_id, payload, created_at
       FROM inbox
       WHERE ref_id IS NOT NULL AND TRIM(ref_id) != ''
         AND LOWER(TRIM(COALESCE(kind, ''))) IN (${ISSUE_DISCUSSION_KINDS_SQL})
         AND ${NON_CC_PAYLOAD_SQL}
       ORDER BY seq ASC`,
    ).all() as unknown as MarkdownInboxRow[];

    const repliesByIssueUpper = new Map<string, MarkdownInboxRow[]>();
    const orphanRefOrder: Array<{ key: string; displayId: string }> = [];
    const seenOrphanKeys = new Set<string>();
    for (const row of allIssueReplies) {
      const refId = String(row.ref_id ?? '').trim();
      if (!refId) continue;
      const kind = String(row.kind ?? '').trim().toLowerCase();
      if (kind === 'deliverable_reply' && !isIssueRefId(refId, knownIssueKeys)) continue;
      const key = refId.toUpperCase();
      let bucket = repliesByIssueUpper.get(key);
      if (!bucket) {
        bucket = [];
        repliesByIssueUpper.set(key, bucket);
      }
      bucket.push(row);
      if (!knownIssueKeys.has(key) && !seenOrphanKeys.has(key)) {
        seenOrphanKeys.add(key);
        orphanRefOrder.push({ key, displayId: refId });
      }
    }

    const deliverablesByIssueUpper = new Map<string, MarkdownDeliverableRow[]>();
    if (hasDeliverables && (issues.length > 0 || orphanRefOrder.length > 0)) {
      const allDeliverables = db.prepare(
        `SELECT source_id, file_path, file_name, title
         FROM deliverables
         WHERE source_id IS NOT NULL AND TRIM(source_id) != ''
           ${deliverablesNotRemovedClause}
         ORDER BY file_n ASC`,
      ).all() as unknown as MarkdownDeliverableRow[];
      for (const item of allDeliverables) {
        const key = String(item.source_id ?? '').trim().toUpperCase();
        if (!key) continue;
        let bucket = deliverablesByIssueUpper.get(key);
        if (!bucket) {
          bucket = [];
          deliverablesByIssueUpper.set(key, bucket);
        }
        bucket.push(item);
      }
    }

    if (issues.length > 0 || orphanRefOrder.length > 0) {
      lines.push('## 工单', '');
      for (const issue of issues) {
        const key = issue.id.trim().toUpperCase();
        appendIssueSection(
          lines,
          issue,
          repliesByIssueUpper.get(key) ?? [],
          deliverablesByIssueUpper.get(key) ?? [],
          '###',
          '####',
        );
      }
      for (const { key, displayId } of orphanRefOrder) {
        lines.push(`### ${displayId}`, '');
        appendInboxEntries(lines, repliesByIssueUpper.get(key) ?? [], '####', displayId);
        appendDeliverables(lines, deliverablesByIssueUpper.get(key) ?? [], '####');
      }
    }
  }

  lines.push('## 记录说明', '', '每条记录保留原始 inbox ID，可用 `ctx show <ID>` 回查逐字原文。', '');
  return lines.join('\n');
}

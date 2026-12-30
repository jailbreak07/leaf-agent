// Single Source of Truth for human Owner inbound inbox message identity
// across Console (`user` / `owner`) and IM channels (`im:<non-empty>`), in both JS and SQL.
// NEVER trusts `kind = 'user_message'` / `'user'` alone without an authentic Owner sender.

export const OWNER_INBOX_SENDER_IDS = ['user', 'owner'] as const;
export const OWNER_INBOX_KINDS = ['user_message', 'user', 'issue.approved', 'issue.rejected'] as const;
export const NON_OWNER_SYNTHETIC_INBOX_KINDS = [
  'alarm',
  'settings.update',
  'idle_sweep',
  'wait.satisfied',
  'inbox.undelivered',
  'issue.read',
  'issue.closed',
  'dream',
  'compact',
  'delivery_hint',
] as const;

const OWNER_SENDER_ID_SET: ReadonlySet<string> = new Set<string>(OWNER_INBOX_SENDER_IDS);
const RESERVED_OWNER_INBOX_KIND_SET: ReadonlySet<string> = new Set<string>(OWNER_INBOX_KINDS);
const NON_OWNER_SYNTHETIC_KIND_SET: ReadonlySet<string> = new Set<string>(
  NON_OWNER_SYNTHETIC_INBOX_KINDS,
);
const SAFE_SQL_QUALIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const sqlStringList = (values: readonly string[]): string =>
  values.map((v) => `'${v.replaceAll("'", "''")}'`).join(', ');
const OWNER_SENDER_IDS_SQL = sqlStringList(OWNER_INBOX_SENDER_IDS);
const NON_OWNER_SYNTHETIC_KINDS_SQL = sqlStringList(NON_OWNER_SYNTHETIC_INBOX_KINDS);

export interface OwnerInboxMessageInput {
  senderId?: string | null;
  kind?: string | null;
}

export interface ParsedImSenderId {
  readonly connectorInstanceId: string | null;
  readonly channel: string;
  readonly sender: string;
}

/**
 * Parses a Gateway IM `sender_id` in either the 4-segment connector-scoped format
 * (`im:<connectorInstanceId>:<channel>:<sender>`) or the legacy 3-segment format
 * (`im:<channel>:<sender>`). Returns `null` for non-IM or malformed sender IDs.
 */
export function parseImSenderId(senderId?: string | null): ParsedImSenderId | null {
  if (typeof senderId !== 'string') return null;
  const trimmed = senderId.trim();
  if (!trimmed.toLowerCase().startsWith('im:')) return null;
  const parts = trimmed.split(':');
  if (parts.length >= 4) {
    const connectorInstanceId = parts[1]?.trim() ?? '';
    const channel = parts[2]?.trim().toLowerCase() ?? '';
    const sender = parts.slice(3).join(':').trim();
    if (!connectorInstanceId || !channel || !sender) return null;
    return { connectorInstanceId, channel, sender };
  }
  if (parts.length === 3) {
    const channel = parts[1]?.trim().toLowerCase() ?? '';
    const sender = parts[2]?.trim() ?? '';
    if (!channel || !sender) return null;
    return { connectorInstanceId: null, channel, sender };
  }
  return null;
}

/**
 * Extracts the normalized IM channel name from a 4-segment (`im:<instance>:<channel>:<user>`)
 * or legacy 3-segment (`im:<channel>:<user>`) sender ID.
 */
export function extractImChannel(senderId?: string | null): string | null {
  const parsed = parseImSenderId(senderId);
  if (parsed) return parsed.channel;
  if (typeof senderId !== 'string') return null;
  const trimmed = senderId.trim();
  if (!trimmed.toLowerCase().startsWith('im:')) return null;
  const parts = trimmed.split(':');
  const fallback = (parts.length >= 4 ? parts[2] : parts[1])?.trim().toLowerCase() ?? '';
  return fallback || null;
}

export function isSyntheticInboxKind(kind?: string | null): boolean {
  if (typeof kind !== 'string') return false;
  const norm = kind.trim().toLowerCase();
  return norm.length > 0 && NON_OWNER_SYNTHETIC_KIND_SET.has(norm);
}

/**
 * Returns `true` only for authentic human Owner sender identities:
 * Console (`user` / `owner`) or a trusted gateway IM identity (`im:<non-empty>`).
 */
export function isTrustedOwnerSenderId(senderId?: string | null): boolean {
  if (typeof senderId !== 'string') return false;
  const norm = senderId.trim().toLowerCase();
  if (!norm) return false;
  return OWNER_SENDER_ID_SET.has(norm) || (norm.startsWith('im:') && norm.length > 3);
}

/**
 * Returns `true` for inbox kinds reserved exclusively for human Owner senders
 * (`user_message`, `user`).
 */
export function isReservedOwnerInboxKind(kind?: string | null): boolean {
  if (typeof kind !== 'string') return false;
  const norm = kind.trim().toLowerCase();
  return norm.length > 0 && RESERVED_OWNER_INBOX_KIND_SET.has(norm);
}

/**
 * Strict Owner inbound inbox predicate:
 * Returns `true` iff the message comes from a verified human Owner sender
 * (`user`, `owner`, or `im:<non-empty>`) and is NOT a synthetic/system inbox kind.
 * A non-Owner actor setting `kind = 'user_message'` or `'user'` NEVER satisfies this predicate.
 */
export function isOwnerInboxMessage(input: OwnerInboxMessageInput): boolean {
  if (isSyntheticInboxKind(input.kind)) {
    return false;
  }
  return isTrustedOwnerSenderId(input.senderId);
}

/**
 * Builds a parenthesized SQL boolean predicate matching the exact same strict human
 * Owner inbound inbox semantics as `isOwnerInboxMessage`.
 *
 * When `columnPrefix` is supplied (e.g. `'ib'` or `'i'`), it is strictly
 * validated against `/^[A-Za-z_][A-Za-z0-9_]*$/` before interpolation.
 * For persisted user turns, the same fields live in the validated message JSON.
 */
export function ownerInboxSqlPredicate(columnPrefix?: string, source: 'inbox' | 'messageMeta' = 'inbox'): string {
  let prefix = '';
  if (columnPrefix !== undefined && columnPrefix !== '') {
    if (!SAFE_SQL_QUALIFIER_RE.test(columnPrefix)) {
      throw new Error(`Invalid SQL column qualifier: ${JSON.stringify(columnPrefix)}`);
    }
    prefix = `${columnPrefix}.`;
  }
  const sender = source === 'messageMeta' ? `json_extract(${prefix}meta, '$.senderId')` : `${prefix}sender_id`;
  const kind = source === 'messageMeta' ? `json_extract(${prefix}meta, '$.inboxKind')` : `${prefix}kind`;
  const normSender = `LOWER(TRIM(COALESCE(${sender}, '')))`;
  const normKind = `LOWER(TRIM(COALESCE(${kind}, '')))`;
  return `((${normSender} IN (${OWNER_SENDER_IDS_SQL}) OR (SUBSTR(${normSender}, 1, 3) = 'im:' AND LENGTH(${normSender}) > 3)) AND ${normKind} NOT IN (${NON_OWNER_SYNTHETIC_KINDS_SQL}))`;
}

/** Desktop panic covers all conversations on a target. Console Stop covers the current chat. */
export function chatStopScope(reason?: string | null): 'all' | 'conversation' | null {
  const value = reason?.trim().toLowerCase();
  if (!value) return null;
  if (value === 'panic_stop' || value.startsWith('panic_stop:')) return 'all';
  return value === 'owner_stop' || value === 'owner_stopped' || value === 'user_stop' ? 'conversation' : null;
}

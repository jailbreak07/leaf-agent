const INBOX_TEXT_FIELDS = ['goal', 'text', 'body', 'message'] as const;

/**
 * Extracts prompt text from an inbox payload, handling:
 * - Turn-1 goal/delegate payloads (`payload.goal`)
 * - Standard message payloads (`payload.text`)
 * - Warm-worker Turn-2+ `ctx post --to <actor>` payloads (`payload.body`)
 * - Generic message payloads (`payload.message`)
 * Falls back to `JSON.stringify(payload)` only when none of those string fields are present.
 */
export function extractInboxPayloadText(
  payload: Record<string, unknown> | string | null | undefined,
): string {
  if (typeof payload === 'string') {
    return payload;
  }
  if (!payload || typeof payload !== 'object') {
    return JSON.stringify(payload ?? {});
  }
  let firstString: string | null = null;
  for (const key of INBOX_TEXT_FIELDS) {
    const val = payload[key];
    if (typeof val === 'string') {
      if (val.trim().length > 0) return val;
      if (firstString === null) firstString = val;
    }
  }
  return firstString !== null ? firstString : JSON.stringify(payload);
}

// Preserve the fields used to attribute replayed inbox entries. Do not copy
// arbitrary payload keys into message metadata (sender and kind are authoritative).
export function compactInboxMeta(payload: Record<string, unknown>, refId?: string | null) {
  const meta: Record<string, unknown> = {};
  for (const value of [payload.issueId, payload.issue, refId]) {
    if (typeof value === 'string' && /^I\d+$/i.test(value.trim())) {
      meta.issueId = value.trim();
      break;
    }
  }
  if (Array.isArray(payload.issueIds)) meta.issueIds = payload.issueIds;
  for (const key of ['cc', 'external', 'dream', 'scheduled']) {
    if (typeof payload[key] === 'boolean') meta[key] = payload[key];
  }
  if (payload._schedule !== undefined) meta.scheduled = true;
  return meta;
}

const CHANNEL_ENVELOPE_TAG_RE =
  /<((?:\s*\/\s*)?(?:ch:[a-z0-9_:-]+|fyi|sys|recovery-notice|world(?:-delta)?|user-profile|memory|leaf-system-context|entry|embed|compact-handoff|session-continuity-recovery)(?=[\s/>]|$))/gi;

export function neutralizeChannelEnvelopeTags(body: string): string {
  return body.replace(CHANNEL_ENVELOPE_TAG_RE, '&lt;$1');
}

// Escape source text before expanding references, leaving generated wrappers intact.
export function neutralizeHandoffBody(body: string, trusted = false): string {
  return trusted
    ? body.replace(/<(?=\s*\/\s*(?:entry|embed|compact-handoff)(?=[\s/>]|$))/gi, '&lt;')
    : neutralizeChannelEnvelopeTags(body);
}

export function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

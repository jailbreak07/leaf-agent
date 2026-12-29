import type {
  GatewayRoStore,
  ImAttachment,
  ImInboundMessage,
  ImRouteTarget,
  WireIssue,
} from '../../gateway/src/index.ts';
import {
  findDetailedProtectedSpans,
  findFencedCodeLines,
  isBackslashEscaped,
  normalizeLineEndings,
} from '../../platform/src/markdown-spans.ts';

const UNSCHEDULABLE_ACTOR_STATUSES = new Set([
  'exited',
  'killed',
  'closed',
  'stopped',
  'done',
  'failed',
  'terminated',
  'held',
  'paused',
]);

const LEADING_ISSUE_PREFIX_RE = /^(?:(?:回复|reply)\s*)?(I\d+)\s*[:：]\s*(\S[\s\S]*)$/i;
const ISSUE_ID_MENTION_RE = /(?<![A-Za-z0-9_])I(\d+)(?![A-Za-z0-9_])/g;

export type FeishuIssueRouteMatchSource = 'quote' | 'text';

export interface ResolveFeishuInboundRouteInput {
  parentMessageId?: string | null;
  upperMessageId?: string | null;
  rootMessageId?: string | null;
  text: string;
  defaultTargetActorId: string;
  lookupIssueByMessageId?: (messageId: string) => string | null;
  lookupInboxSeqByMessageId?: (messageId: string) => number | null;
  roStore?: GatewayRoStore | null;
  onStaleIssueRef?: (info: {
    issueId: string;
    source: FeishuIssueRouteMatchSource;
    refMessageId: string | null;
  }) => void;
  onAmbiguousIssueRef?: (info: {
    issueId: string;
    otherIssueIds: string[];
    source: FeishuIssueRouteMatchSource;
    refMessageId: string | null;
  }) => void;
}

export interface ResolveFeishuInboundRouteResult {
  routeHint: ImRouteTarget;
  matchedSource: FeishuIssueRouteMatchSource | null;
}

export function normalizeFeishuIssueId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return /^i\d+$/i.test(trimmed) ? trimmed.toUpperCase() : trimmed;
}

function stripNonProseForIssueScan(text: string): string {
  const lines = normalizeLineEndings(text).split('\n');
  const fenced = findFencedCodeLines(lines);
  return lines
    .map((line, idx) => {
      if (fenced[idx]) return '';
      const spans = findDetailedProtectedSpans(line, false);
      if (spans.length === 0) return line;
      const masked: Array<[number, number]> = [];
      let floor = 0;
      for (const span of spans) {
        let start = span.start;
        const end = span.end;
        if (span.kind === 'link') {
          let depth = 1;
          let pos = start - 1;
          while (pos >= floor && depth > 0) {
            const ch = line[pos];
            if (ch === ']' && !isBackslashEscaped(line, pos)) depth += 1;
            else if (ch === '[' && !isBackslashEscaped(line, pos) && --depth === 0) {
              if (pos > 0 && line[pos - 1] === '!' && !isBackslashEscaped(line, pos - 1)) {
                start = pos - 1;
              }
              break;
            }
            pos -= 1;
          }
          if (depth !== 0) floor = end;
        }
        while (masked.length > 0 && masked[masked.length - 1]![0] >= start) {
          masked.pop();
        }
        if (masked.length > 0 && masked[masked.length - 1]![1] > start) {
          masked[masked.length - 1]![1] = Math.max(masked[masked.length - 1]![1], end);
        } else {
          masked.push([start, end]);
        }
      }
      let out = '';
      let cursor = 0;
      for (const [mStart, mEnd] of masked) {
        if (mStart > cursor) out += line.slice(cursor, mStart);
        out += ' ';
        cursor = mEnd;
      }
      if (cursor < line.length) out += line.slice(cursor);
      return out;
    })
    .join('\n');
}

/**
 * Extracts all distinct uppercase `I<digits>` issue IDs mentioned in user prose
 * (matching CJK-adjacent tokens like `把I43关掉` while ignoring lowercase tokens like
 * `i7` / `i18n`, code spans, URLs, Markdown images, and alphanumeric identifiers like
 * `API200` or `I42_foo`).
 */
export function extractAllMentionedIssueIds(text: string): string[] {
  if (typeof text !== 'string' || !text) return [];
  const prose = stripNonProseForIssueScan(text);
  const found: string[] = [];
  const seen = new Set<string>();
  for (const m of prose.matchAll(ISSUE_ID_MENTION_RE)) {
    const id = `I${m[1]!}`;
    if (!seen.has(id)) {
      seen.add(id);
      found.push(id);
    }
  }
  return found;
}

/**
 * Safely extracts an explicit single-issue reply prefix from Feishu text, such as:
 * - `I42: 同意，按方案A执行`
 * - `I42：通过`
 * - `回复 I42: 可以上线`
 *
 * Returns `null` for ordinary main-chat prose (no leading colon separator), mid-sentence
 * mentions (`帮我看下 I42`), empty bodies (`I42:`), or ANY message referencing another
 * distinct issue ID anywhere in the text (`I42: 同意，I43: 拒绝`, `I42: 同时处理 I43`,
 * `I42: ...\nI43: ...`) so multi-issue instructions always stay in main chat for Master.
 */
export function extractExplicitIssueIdFromText(text: string): string | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  const match = trimmed.match(LEADING_ISSUE_PREFIX_RE);
  if (!match) return null;

  const primaryId = match[1]!.toUpperCase();
  const body = match[2]!;
  if (body.startsWith('//')) return null;

  const mentioned = extractAllMentionedIssueIds(body);
  if (mentioned.some((id) => id !== primaryId)) {
    return null;
  }

  return primaryId;
}

function isNonUserActor(id: unknown): id is string {
  if (typeof id !== 'string') return false;
  const norm = id.trim().toLowerCase();
  return norm.length > 0 && norm !== 'user' && norm !== 'owner';
}

function isSchedulableStatus(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  const norm = status.trim().toLowerCase();
  return norm.length > 0 && !UNSCHEDULABLE_ACTOR_STATUSES.has(norm);
}

/**
 * Resolves the target actor for a Feishu Owner reply routed into an existing issue.
 * Prefers a live schedulable non-user assignee, excluding all terminal (`exited`, `killed`,
 * `closed`, `stopped`, `done`, `failed`, `terminated`) and paused (`held`, `paused`)
 * actors, and falls back to `defaultTargetActorId`.
 */
export function resolveFeishuIssueReplyTargetActor(
  roStore: GatewayRoStore | null | undefined,
  issue: WireIssue,
  defaultTargetActorId: string,
): string {
  if (!roStore || typeof roStore.getAgent !== 'function') {
    return defaultTargetActorId;
  }

  const activeAssignee = isNonUserActor(issue.assignee_id) ? issue.assignee_id.trim() : null;
  const direct = activeAssignee ? roStore.getAgent(activeAssignee) : null;
  if (activeAssignee && direct && isSchedulableStatus(direct.status)) return activeAssignee;

  return defaultTargetActorId;
}

/**
 * Resolves `ImInboundMessage.routeHint` for a Feishu Owner message:
 * 1. Quoted reply (`parent_id` -> `upper_message_id` -> `root_id`) mapped to a known issue card/message.
 * 2. Explicit single-issue prefix (`Ixxxx: ...` / `Ixxxx：...` / `回复 Ixxxx: ...`), verified against `roStore`.
 * 3. Multi-issue / conflict guard: if the message text mentions any OTHER distinct `Ixxxx` issue ID
 *    (whether via quote or explicit prefix), safely falls back to main chat (`user_message`) so Master
 *    can split/handle all referenced issues without prematurely clearing any issue's `owner_requests`.
 * 4. Coordinator sync point: when primary target is a non-root actor (e.g. a live worker), attaches
 *    `fallbackTargetActorId` and `ccTargetActorId` pointing to `defaultTargetActorId` so transient
 *    worker exit falls back cleanly and Master always receives full visibility.
 * 5. Safe degradation to main chat (`routeHint` without `issueId`) when no match or issue no longer exists.
 */
export function resolveFeishuInboundRoute(
  input: ResolveFeishuInboundRouteInput,
): ResolveFeishuInboundRouteResult {
  const fallback: ResolveFeishuInboundRouteResult = {
    routeHint: {
      targetActorId: input.defaultTargetActorId,
      readUrgency: 'now',
    },
    matchedSource: null,
  };

  let candidate: {
    issueId: string;
    source: FeishuIssueRouteMatchSource;
    refMessageId: string | null;
  } | null = null;

  const refIds: string[] = [];
  if (input.lookupIssueByMessageId) {
    for (const raw of [input.parentMessageId, input.upperMessageId, input.rootMessageId]) {
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (trimmed && !refIds.includes(trimmed)) {
        refIds.push(trimmed);
      }
    }
    for (const refId of refIds) {
      const mapped = normalizeFeishuIssueId(input.lookupIssueByMessageId(refId));
      if (mapped) {
        candidate = { issueId: mapped, source: 'quote', refMessageId: refId };
        break;
      }
    }
  }

  const hasIssueLookup = Boolean(input.roStore && typeof input.roStore.getIssueById === 'function');
  if (!candidate && hasIssueLookup) {
    const textIssueId = extractExplicitIssueIdFromText(input.text);
    if (textIssueId) {
      candidate = { issueId: textIssueId, source: 'text', refMessageId: null };
    }
  }

  if (!candidate) {
    return fallback;
  }

  // Unified multi-issue / quote-vs-body conflict guard:
  // If the text mentions any distinct issue ID other than the matched target, fall back to
  // main chat so Master handles all referenced issues without prematurely resolving open requests.
  const otherIssueIds = extractAllMentionedIssueIds(input.text).filter(
    (id) => id !== candidate!.issueId,
  );
  if (otherIssueIds.length > 0) {
    input.onAmbiguousIssueRef?.({
      issueId: candidate.issueId,
      otherIssueIds,
      source: candidate.source,
      refMessageId: candidate.refMessageId,
    });
    return fallback;
  }

  const quotedInboxSeq =
    candidate.source === 'quote' && input.lookupInboxSeqByMessageId
      ? (() => {
          const checkIds = candidate.refMessageId
            ? [candidate.refMessageId, ...refIds.filter((id) => id !== candidate!.refMessageId)]
            : refIds;
          for (const refId of checkIds) {
            if (
              refId !== candidate!.refMessageId &&
              input.lookupIssueByMessageId &&
              normalizeFeishuIssueId(input.lookupIssueByMessageId(refId)) !== candidate!.issueId
            ) {
              continue;
            }
            const seq = input.lookupInboxSeqByMessageId!(refId);
            if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0) {
              return seq;
            }
          }
          return undefined;
        })()
      : undefined;

  if (hasIssueLookup) {
    const issue = input.roStore!.getIssueById(candidate.issueId);
    if (!issue) {
      input.onStaleIssueRef?.({
        issueId: candidate.issueId,
        source: candidate.source,
        refMessageId: candidate.refMessageId,
      });
      return fallback;
    }
    const targetActorId = resolveFeishuIssueReplyTargetActor(
      input.roStore,
      issue,
      input.defaultTargetActorId,
    );
    const rootId =
      typeof input.roStore!.getRootActorId === 'function' &&
      isNonUserActor(input.roStore!.getRootActorId())
        ? input.roStore!.getRootActorId().trim()
        : null;
    const isRootTarget =
      targetActorId === input.defaultTargetActorId ||
      targetActorId === 'root' ||
      (rootId !== null && targetActorId === rootId);
    return {
      routeHint: {
        targetActorId,
        issueId: issue.id,
        readUrgency: 'now',
        ...(quotedInboxSeq !== undefined ? { seenSeq: quotedInboxSeq } : {}),
        ...(isRootTarget
          ? {}
          : {
              fallbackTargetActorId: input.defaultTargetActorId,
              ccTargetActorId: input.defaultTargetActorId,
            }),
      },
      matchedSource: candidate.source,
    };
  }

  return {
    routeHint: {
      targetActorId: input.defaultTargetActorId,
      issueId: candidate.issueId,
      readUrgency: 'now',
      ...(quotedInboxSeq !== undefined ? { seenSeq: quotedInboxSeq } : {}),
    },
    matchedSource: candidate.source,
  };
}

export function buildRoutedFeishuInboundMessage(params: {
  channel: 'feishu';
  rawMessage: Record<string, unknown>;
  externalMessageId: string;
  conversationId: string;
  senderId: string;
  senderName: string;
  text: string;
  routingText?: string;
  attachments: ImAttachment[];
  receivedAt: number;
  feishuCreatedAtMs: number | null;
  channelMeta: Record<string, unknown>;
  defaultTargetActorId: string;
  lookupIssueByMessageId?: (messageId: string) => string | null;
  lookupInboxSeqByMessageId?: (messageId: string) => number | null;
  roStore?: GatewayRoStore | null;
  onStaleIssueRef?: ResolveFeishuInboundRouteInput['onStaleIssueRef'];
  onAmbiguousIssueRef?: ResolveFeishuInboundRouteInput['onAmbiguousIssueRef'];
}): ImInboundMessage & { routeHint: ImRouteTarget } {
  const { rawMessage } = params;
  const parentMessageId =
    (typeof rawMessage.parent_id === 'string' && rawMessage.parent_id.trim()) || null;
  const upperMessageId =
    (typeof rawMessage.upper_message_id === 'string' && rawMessage.upper_message_id.trim()) || null;
  const rootMessageId =
    (typeof rawMessage.root_id === 'string' && rawMessage.root_id.trim()) || null;
  const { routeHint, matchedSource } = resolveFeishuInboundRoute({
    parentMessageId,
    upperMessageId,
    rootMessageId,
    text: params.routingText ?? params.text,
    defaultTargetActorId: params.defaultTargetActorId,
    lookupIssueByMessageId: params.lookupIssueByMessageId,
    lookupInboxSeqByMessageId: params.lookupInboxSeqByMessageId,
    roStore: params.roStore,
    onStaleIssueRef: params.onStaleIssueRef,
    onAmbiguousIssueRef: params.onAmbiguousIssueRef,
  });

  return {
    channel: params.channel,
    externalMessageId: params.externalMessageId,
    conversationId: params.conversationId,
    threadId:
      (typeof rawMessage.thread_id === 'string' && rawMessage.thread_id) ||
      rootMessageId ||
      null,
    replyToExternalId: parentMessageId,
    senderId: params.senderId,
    senderName: params.senderName,
    text: params.text,
    ...(params.attachments.length > 0 ? { attachments: params.attachments } : {}),
    receivedAt: params.receivedAt,
    ...(params.feishuCreatedAtMs !== null ? { sourceCreatedAt: params.feishuCreatedAtMs } : {}),
    routeHint,
    channelMeta: {
      ...params.channelMeta,
      ...(matchedSource ? { issueRouteSource: matchedSource } : {}),
    },
  };
}

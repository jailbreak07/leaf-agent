import { discoveryPrompt } from './discovery.ts';
// Unified source-based channel envelope formatter
// across Native CLI, Delegate, API (pi-core) hydration, and mid-turn step drain.

import {
  isOwnerInboxMessage,
  neutralizeChannelEnvelopeTags,
  isSyntheticInboxKind,
  isTrustedOwnerSenderId,
  resolveRuntimeCompactAtTokens,
} from '../../platform/src/index.ts';
import { queryActorPostCompactMetricsLight, resolveEffectiveActorContextMetrics } from '../../store/src/index.ts';
import { formatInboxBody } from './inbox-attachments.ts';
import { readLiveActorContextTelemetry } from './live-context-telemetry.ts';
import {
  formatCompactTokenCount,
  formatUtcTimestamp,
  resolveCompactThresholds,
} from './pi-core/compact.ts';
import { escapeXmlAttr } from './pi-core/embed.ts';
import type { ActorRecord, ReadOnlyLocalStore } from './store-ro.ts';

export { resolveUploadDir } from './inbox-attachments.ts';
export { escapeXmlAttr };

const ISSUE_REF_RE = /^I\d+$/i;
const ENVELOPE_WRAPPED_TAG_RE =
  /^\s*(?:<(ch:(?:owner|parent|worker|external)|fyi|sys)\b[^>]*>[\s\S]*<\/\1>|<(sys|recovery-notice)\b[^>]*\/>)\s*$/;
const TRUSTED_UNESCAPED_ENVELOPE_TAGS: ReadonlySet<string> = new Set(['ch:owner', 'sys']);
export const WORKER_REPORT_OVERFLOW_THRESHOLD_CHARS = 6_000;
export const WORKER_REPORT_HEAD_CHARS = 2_000;
export const WORKER_REPORT_TAIL_CHARS = 2_500;
export const WORKER_REPORT_MIDDLE_ERROR_SCAN_MAX_CHARS = 400;

const BENIGN_ZERO_FAILURE_PHRASE_RE =
  /\b(?:0\s+(?:fail(?:ed|ures?)?|errors?|blockers?)|(?:fail(?:ed|ures?)?|errors?|blockers?)\s*[:=]?\s*0|(?:exit(?:ed)?(?:\s+with)?\s+code|exit_code|exitCode)\s*[:=]?\s*0)\b/gi;
const MIDDLE_FAILURE_LINE_RE =
  /\b(?:ERROR|ERR_[A-Z0-9_]+|FATAL|FAIL(?:ED|URE)?|NO-GO|BLOCKER|EXCEPTION|PANIC|AssertionError|TypeError|SyntaxError|ReferenceError|UnhandledPromiseRejection)\b|\b(?:exit(?:ed)?(?:\s+with)?\s+code|exit_code|exitCode)\s*[:=]?\s*[1-9]\d*\b|^\s*not\s+ok\b|✖|❌/i;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sliceHeadSurrogateSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1;
  }
  return text.slice(0, end);
}

function scanMiddleFailureLines(middle: string, maxChars: number): string {
  if (!middle || maxChars <= 0) return '';
  const seen = new Set<string>();
  const picked: string[] = [];
  let used = 0;

  for (const rawLine of middle.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const strippedZeroCounts = trimmed.replace(BENIGN_ZERO_FAILURE_PHRASE_RE, '');
    if (!MIDDLE_FAILURE_LINE_RE.test(strippedZeroCounts)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);

    const sepLen = picked.length > 0 ? 1 : 0;
    const remaining = maxChars - used - sepLen;
    if (remaining <= 0) break;

    if (trimmed.length <= remaining) {
      picked.push(trimmed);
      used += sepLen + trimmed.length;
    } else if (remaining >= 2) {
      const clipped = `${sliceHeadSurrogateSafe(trimmed, remaining - 1)}…`;
      picked.push(clipped);
      used += sepLen + clipped.length;
      break;
    } else {
      break;
    }
  }

  return picked.join('\n');
}

// Fold entire generated blocks before any character slicing or failure-line
// scanning. Worker envelopes have already escaped the tags at receipt time.
// Keep the target readable even when a short report contains only a reference.
export function collapseReportEmbeds(body: string, escaped = false): string {
  const tag = escaped
    ? /&lt;embed id="([^"]+)"[^>]*>|&lt;\/embed>/g
    : /<embed id="([^"]+)"[^>]*>|<\/embed>/g;
  let depth = 0;
  let offset = 0;
  let result = '';
  for (const match of body.matchAll(tag)) {
    if (match[1]) {
      if (depth++ === 0) result += body.slice(offset, match.index) + `[ctx show ${match[1]}]`;
    } else if (depth > 0 && --depth === 0) {
      offset = match.index + match[0].length;
    }
  }
  return depth ? result : result + body.slice(offset);
}

/**
 * Inbound overflow valve for oversized `<ch:worker>` reports to coordinators.
 * Keeps Head 2,000 + Tail 2,500 chars when body > 6,000 chars, collapses the middle with a
 * `ctx show <id>` pointer, and surfaces obvious error/fail/exit-code lines from the collapsed
 * middle (capped at 400 chars). Underlying inbox/messages_meta rows remain verbatim.
 */
export function applyWorkerReportOverflowValve(body: string, entryId: string | null): string {
  if (body.length <= WORKER_REPORT_OVERFLOW_THRESHOLD_CHARS) return body;

  const preview = collapseReportEmbeds(body);
  if (preview !== body) {
    const pointer = entryId ? `\n[full report: ctx show ${entryId}]` : '';
    if (preview.length + pointer.length <= WORKER_REPORT_OVERFLOW_THRESHOLD_CHARS) return preview + pointer;
    body = preview;
  }

  let headEnd = WORKER_REPORT_HEAD_CHARS;
  if (
    headEnd > 0 &&
    headEnd < body.length &&
    isHighSurrogate(body.charCodeAt(headEnd - 1)) &&
    isLowSurrogate(body.charCodeAt(headEnd))
  ) {
    headEnd -= 1;
  }

  let tailStart = body.length - WORKER_REPORT_TAIL_CHARS;
  if (
    tailStart > 0 &&
    tailStart < body.length &&
    isHighSurrogate(body.charCodeAt(tailStart - 1)) &&
    isLowSurrogate(body.charCodeAt(tailStart))
  ) {
    tailStart += 1;
  }

  if (tailStart <= headEnd) return body;

  const head = body.slice(0, headEnd);
  const middle = body.slice(headEnd, tailStart);
  const tail = body.slice(tailStart);
  const pointer = entryId
    ? `full report: ctx show ${entryId}`
    : 'full report preserved in inbox/messages_meta';
  const pointerLine = `[... omitted ${middle.length} chars; ${pointer} ...]`;
  const scannedErrors = scanMiddleFailureLines(middle, WORKER_REPORT_MIDDLE_ERROR_SCAN_MAX_CHARS);
  const middleNotice = scannedErrors
    ? `${pointerLine}\n[middle error/fail lines (max ${WORKER_REPORT_MIDDLE_ERROR_SCAN_MAX_CHARS} chars):\n${scannedErrors}\n]`
    : pointerLine;
  return `${head}\n${middleNotice}\n${tail}`;
}

const nonEmpty = (v: unknown): string | null =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;

export { neutralizeChannelEnvelopeTags };

export function extractChannelEnvelopeTag(text: string): string | null {
  const match = ENVELOPE_WRAPPED_TAG_RE.exec(text);
  if (!match) return null;
  return match[1] ?? match[2] ?? null;
}

export function isAlreadyChannelEnveloped(
  text: string,
  allowedTags?: ReadonlySet<string> | readonly string[],
): boolean {
  const tag = extractChannelEnvelopeTag(text);
  if (!tag) return false;
  if (!allowedTags) return true;
  return Array.isArray(allowedTags) ? allowedTags.includes(tag) : (allowedTags as ReadonlySet<string>).has(tag);
}

export interface ChannelEnvelopeItem {
  readUrgency?: string;
  id?: string | null;
  seq?: number;
  targetActorId?: string | null;
  senderId?: string | null;
  kind?: string | null;
  refId?: string | null;
  createdAt?: number | null;
  deliverAt?: number | null;
  dedupKey?: string | null;
  payload?: Record<string, unknown> | null;
}

export interface FormatAgyInboxPromptOptions {
  actor?: Pick<ActorRecord, 'id' | 'kind' | 'parentId' | 'projectId'> | null;
  store?: ReadOnlyLocalStore | null;
  messageId?: string;
  uploadsDir?: string;
  dbPath?: string;
  attachmentsDir?: string;
  settingsPath?: string;
  policyFilePath?: string;
  compactAtTokens?: number;
  env?: NodeJS.ProcessEnv;
  /** Pre-snapshotted worker telemetry for byte-identical re-hydration. */
  workerCtx?: string | null;
}

export type FormatChannelEnvelopeOptions = FormatAgyInboxPromptOptions;

export interface WorkerTelemetrySnapshot {
  ctx: string;
}

export function formatRecoveryNotice(opts: {
  reason: 'compact_handoff' | 'runtime_switch' | 'turn_retry';
  boundary?: string | null;
  tsMs?: number | null;
}): string {
  const attrs: string[] = [`reason="${escapeXmlAttr(opts.reason)}"`];
  const boundary = nonEmpty(opts.boundary);
  if (boundary) attrs.push(`boundary="${escapeXmlAttr(boundary)}"`);
  attrs.push(`ts="${escapeXmlAttr(formatUtcTimestamp(opts.tsMs))}"`);
  return `<recovery-notice ${attrs.join(' ')} />`;
}

export function formatShiftRotationNotice(tsMs?: number | null): string {
  const ts = formatUtcTimestamp(tsMs);
  return [
    `<sys kind="shift_rotation" ts="${escapeXmlAttr(ts)}">`,
    'This runtime is approaching its scheduled handover window. At your next natural breakpoint, run `ctx compact` so the next turn hands over cleanly without wasting prompt cache.',
    '</sys>',
  ].join('\n');
}

/**
 * Minimal 1-line protocol marker injected on the immediately following same-session `--resume`
 * turn after a confirmed-ingested preemption (`user_abort`) drained the previous turn's inbox
 * batch, avoiding O(N^2) raw message re-injection.
 */
export function formatPreemptResumeNotice(prevSeqs: readonly number[]): string | null {
  const uniqueSeqs: number[] = [];
  const seen = new Set<number>();
  for (const seq of prevSeqs) {
    if (typeof seq === 'number' && Number.isFinite(seq) && seq >= 0) {
      const n = Math.floor(seq);
      if (!seen.has(n)) {
        seen.add(n);
        uniqueSeqs.push(n);
      }
    }
  }
  if (uniqueSeqs.length === 0) return null;
  const seqAttr = escapeXmlAttr(uniqueSeqs.join(','));
  return `<sys kind="preempt_resume" prev_seqs="${seqAttr}" note="Previous turn was preempted after ingesting these seqs before sending a final reply; address any unanswered items along with the new input below." />`;
}

function resolveLatestActorContextWindowTokens(
  store: ReadOnlyLocalStore | null | undefined,
  actorId: string,
): number | undefined {
  if (!actorId || !store?.messages) return undefined;
  try {
    const msgs =
      typeof store.messages.listRecentByActor === 'function'
        ? store.messages.listRecentByActor(actorId, { limit: 20, kinds: ['assistant', 'delegate', 'compact'] })
        : [...store.messages.listByActor(actorId)].reverse().slice(0, 20);
    for (const m of msgs) {
      if (!m) continue;
      if (m.kind === 'compact') break;
      const raw = m.meta?.contextWindowTokens;
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return Math.floor(raw);
      }
    }
  } catch {
    // Graceful fallback when minimal store mocks lack listByActor
  }
  return undefined;
}

function resolveLatestActorCompactBoundary(
  store: ReadOnlyLocalStore | null | undefined,
  actorId: string,
): string {
  if (!actorId || !store) return 'genesis';
  try {
    if (typeof store.messages?.findLatestCompactId === 'function') {
      return store.messages.findLatestCompactId(actorId) ?? 'genesis';
    }
    if (typeof store.messages?.listByActor === 'function') {
      const msgs = store.messages.listByActor(actorId);
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (msgs[i]?.kind === 'compact' && msgs[i]!.id) return msgs[i]!.id;
      }
    }
  } catch {
    // Graceful fallback for minimal mocks
  }
  return 'genesis';
}

export function snapshotWorkerTelemetry(
  workerActorId: string,
  store: ReadOnlyLocalStore | null | undefined,
  opts?: {
    payload?: Record<string, unknown> | null;
    compactAtTokens?: number;
    contextWindowTokens?: number;
    settingsPath?: string;
    policyFilePath?: string;
    dbPath?: string;
    env?: NodeJS.ProcessEnv;
    precomputedCtx?: string | null;
  },
): WorkerTelemetrySnapshot {
  if (opts?.precomputedCtx) {
    return { ctx: opts.precomputedCtx };
  }
  const effectiveDbPath = opts?.dbPath ?? store?.dbPath;
  const explicitContextWindowTokens =
    typeof opts?.contextWindowTokens === 'number' && Number.isFinite(opts.contextWindowTokens) && opts.contextWindowTokens > 0
      ? Math.floor(opts.contextWindowTokens)
      : undefined;
  const compactOptions = {
    explicit: opts?.compactAtTokens,
    settingsPath: opts?.settingsPath,
    policyFilePath: opts?.policyFilePath,
    dbPath: effectiveDbPath,
    env: opts?.env,
  };
  let usedTokens: number | null;
  let capTokens: number;
  if (workerActorId && store?.db) {
    // The store already reconciles committed and live readings, including
    // same-turn settlement and compact/workspace generation checks.
    const light = queryActorPostCompactMetricsLight(store.db, workerActorId);
    const effective = resolveEffectiveActorContextMetrics(store.db, workerActorId, light, compactOptions);
    usedTokens = effective.usedTokens ?? effective.compactBaselineTokens;
    capTokens = explicitContextWindowTokens === undefined
      ? effective.effectiveCompactAtTokens
      : resolveCompactThresholds({
          contextWindowTokens: explicitContextWindowTokens,
          compactAtTokens: effective.configuredCompactAtTokens,
        }).auto100Tokens;
  } else {
    const live = readLiveActorContextTelemetry(workerActorId, effectiveDbPath, { env: opts?.env });
    const validLive = live && live.compactBoundary === resolveLatestActorCompactBoundary(store, workerActorId)
      ? live : null;
    usedTokens = validLive?.contextTokens ?? null;
    capTokens = resolveCompactThresholds({
      contextWindowTokens: explicitContextWindowTokens ?? validLive?.contextWindowTokens ??
        resolveLatestActorContextWindowTokens(store, workerActorId),
      compactAtTokens: resolveRuntimeCompactAtTokens(compactOptions),
    }).auto100Tokens;
  }

  const formattedUsed =
    usedTokens !== null && usedTokens > 0 ? formatCompactTokenCount(usedTokens) : 'unknown';
  return {
    ctx: `${formattedUsed}/${formatCompactTokenCount(capTokens)}`,
  };
}

export function resolveAgyInboxItemId(
  item: { id?: string | null; seq?: number; targetActorId?: string | null; refId?: string | null; payload?: Record<string, unknown> | null },
  opts?: { messageId?: string },
): string | null {
  const explicit = nonEmpty(opts?.messageId) ?? nonEmpty(item.id);
  if (explicit) return explicit;
  const targetActorId = nonEmpty(item.targetActorId);
  if (targetActorId && typeof item.seq === 'number' && Number.isFinite(item.seq)) return `inbox:${targetActorId}:${item.seq}`;
  const payloadId = nonEmpty(item.payload?.messageId) ?? nonEmpty(item.payload?.msgId);
  if (payloadId) return payloadId;
  if (typeof item.seq === 'number' && Number.isFinite(item.seq)) return `inbox:${item.seq}`;
  return nonEmpty(item.refId);
}

export function formatIssueRevisitText(payload: Record<string, unknown>): string {
  const title = nonEmpty(payload.title);
  const overview = nonEmpty(payload.overview);
  const comment = nonEmpty(payload.latestComment);
  return [
    title && `Title: ${JSON.stringify(title)}`,
    overview && `Overview: ${JSON.stringify(overview)}`,
    comment && `Latest comment: ${JSON.stringify(comment)}`,
  ].filter(Boolean).join('\n');
}

function buildEnvelope(
  tag: string,
  attrs: ReadonlyArray<readonly [string, string | null | undefined]>,
  body: string,
): string {
  const renderedAttrs = attrs
    .filter(([, v]) => typeof v === 'string' && v.length > 0)
    .map(([k, v]) => `${k}="${escapeXmlAttr(v!)}"`)
    .join(' ');
  const open = renderedAttrs ? `<${tag} ${renderedAttrs}>` : `<${tag}>`;
  const safeBody = TRUSTED_UNESCAPED_ENVELOPE_TAGS.has(tag)
    ? body
    : neutralizeChannelEnvelopeTags(body);
  return `${open}\n${safeBody}\n</${tag}>`;
}

/**
 * Deterministic source-based channel envelope formatter shared across Native CLI, Delegate,
 * API (`pi-core`) hydration, and mid-turn step drain (Section 4.5).
 * Attributes are XML-attribute-escaped; trusted `ch:owner`/`sys` bodies are emitted verbatim UTF-8,
 * while untrusted / non-owner-non-system envelope bodies neutralize embedded channel/protocol tags.
 */
export function formatChannelEnvelope(
  item: ChannelEnvelopeItem,
  expandedText: string,
  opts?: FormatChannelEnvelopeOptions,
): string {
  return wrapChannelBody(item, formatInboxBody(item.payload ?? {}, expandedText, opts), opts);
}

export function wrapChannelBody(
  item: ChannelEnvelopeItem,
  body: string,
  opts?: FormatChannelEnvelopeOptions,
): string {
  const payload = item.payload ?? {};
  const kind = (item.kind ?? '').trim();
  const sender = (item.senderId ?? '').trim();
  const targetActorId = nonEmpty(item.targetActorId) ?? opts?.actor?.id ?? '';
  if (sender === 'user' && kind === 'user_message' && payload.discovery) {
    body = discoveryPrompt(payload.discovery) || body;
  }
  const id = resolveAgyInboxItemId(item, opts);
  const ts = formatUtcTimestamp(item.createdAt);
  const payloadIssueId = nonEmpty(payload.issueId) ?? nonEmpty(payload.issue);
  const refIssueId = item.refId && ISSUE_REF_RE.test(item.refId.trim()) ? item.refId.trim() : null;
  const issueId = payloadIssueId ?? refIssueId;
  const isOwner =
    isOwnerInboxMessage({ senderId: sender, kind }) ||
    ((kind === 'input' || kind === 'user' || kind === '') && isTrustedOwnerSenderId(sender));

  if (kind === 'issue.revisit' && sender === 'harness') {
    const at = payload.revisitAt ?? payload.deferUntil;
    if (!body || body === JSON.stringify(payload)) body = formatIssueRevisitText(payload) || body;
    // System envelopes normally pass through verbatim. Issue content is quoted data.
    return buildEnvelope('sys', [
      ['kind', kind], ['id', id], ['ts', ts], ['issue', issueId],
      ['status', nonEmpty(payload.status)],
      ['due', typeof at === 'number' && at > 0 ? formatUtcTimestamp(at) : null],
    ], neutralizeChannelEnvelopeTags(body));
  }

  const buildFyiAttrs = (
    fromActor: string,
    extraAttrs: ReadonlyArray<readonly [string, string | null | undefined]> = [],
  ): Array<readonly [string, string | null | undefined]> => {
    const explicitDeliveredTo = nonEmpty(payload.deliveredTo) ?? nonEmpty(payload.delivered_to);
    const rawRoutedTo = nonEmpty(payload.routedTo) ?? nonEmpty(payload.routed_to);
    let deliveredToAttr: string | null = explicitDeliveredTo;
    let routedToAttr: string | null = null;
    if (rawRoutedTo) {
      if (!deliveredToAttr && (rawRoutedTo === 'user' || isTrustedOwnerSenderId(rawRoutedTo))) {
        deliveredToAttr = rawRoutedTo;
      } else if (rawRoutedTo !== deliveredToAttr) {
        routedToAttr = rawRoutedTo;
      }
    }
    const needsReplyAttr =
      payload.needsReply === true || payload.needs_reply === true ? 'true' : null;
    const rawPrimarySeq = payload.primarySeq ?? payload.primary_seq;
    const primarySeqAttr =
      typeof rawPrimarySeq === 'number' && Number.isFinite(rawPrimarySeq) && rawPrimarySeq >= 0
        ? String(Math.floor(rawPrimarySeq))
        : nonEmpty(rawPrimarySeq);
    return [
      ['id', id],
      ['from', fromActor],
      ['ts', ts],
      ['issue', issueId],
      ...extraAttrs,
      ['delivered_to', deliveredToAttr],
      ['routed_to', routedToAttr],
      ['needs_reply', needsReplyAttr],
      ['primary_seq', primarySeqAttr],
    ];
  };

  // 1. CC'd issue messages -> self-contained <fyi>
  if (kind === 'issue_say' && payload.cc === true) {
    return buildEnvelope('fyi', buildFyiAttrs(sender || 'unknown'), body);
  }

  // 2. Owner approval card decision -> <ch:owner decision="..."> (or <fyi> for Gateway silent CC)
  // Strictly gated on trusted Owner sender; a non-Owner actor can NEVER forge <ch:owner>.
  if (
    (kind === 'issue.approved' || kind === 'issue.rejected') &&
    (isOwner || isTrustedOwnerSenderId(sender))
  ) {
    if (payload.cc === true) {
      return buildEnvelope(
        'fyi',
        buildFyiAttrs(sender || 'user', [
          ['decision', kind === 'issue.approved' ? 'approved' : 'rejected'],
        ]),
        body,
      );
    }
    return buildEnvelope(
      'ch:owner',
      [
        ['id', id],
        ['ts', ts],
        ['issue', issueId],
        ['decision', kind === 'issue.approved' ? 'approved' : 'rejected'],
      ],
      body,
    );
  }

  // 3. Provider circuit breaker / quarantine recovered -> <sys kind="capacity_recovered">
  if (kind === 'capacity_recovered') {
    return buildEnvelope(
      'sys',
      [
        ['kind', 'capacity_recovered'],
        ['ts', ts],
      ],
      body,
    );
  }

  // 5b. One-shot zero-delivery corrective hint -> <sys kind="delivery_hint">
  if (kind === 'delivery_hint') {
    const effectiveBody =
      body.trim().length > 0
        ? body
        : 'Previous turn ended without calling `ctx post --to user` or `ctx issue say <Ixxxx> --to user`, so nothing was delivered to the Owner. Always send user-facing replies explicitly via `ctx post --to user` or `ctx issue say <Ixxxx> --to user`.';
    return buildEnvelope(
      'sys',
      [
        ['kind', 'delivery_hint'],
        ['issue', issueId],
        ['ts', ts],
      ],
      effectiveBody,
    );
  }

  // 5. Health / fatal alerts -> <sys kind="alert" code="...">
  if (kind === 'alert' || kind === 'engine_halt_alert') {
    const code =
      nonEmpty(payload.errorCode) ??
      nonEmpty(payload.code) ??
      nonEmpty(payload.event) ??
      nonEmpty(payload.reason) ??
      (kind === 'engine_halt_alert' ? 'engine.halt' : 'alert');
    return buildEnvelope(
      'sys',
      [
        ['kind', 'alert'],
        ['code', code],
        ['ts', ts],
      ],
      body,
    );
  }

  const isCoordinatorRecipient = opts?.actor
    ? opts.actor.kind === 'root'
    : true;

  const renderWorkerReportEnvelope = (
    workerId: string,
    extraAttr: [string, string | null | undefined],
  ): string => {
    const renderedBody = isCoordinatorRecipient ? applyWorkerReportOverflowValve(body, id) : body;
    return buildEnvelope(
      'ch:worker',
      [
        ['id', id],
        ['from', workerId],
        ['ts', ts],
        extraAttr,
      ],
      renderedBody,
    );
  };

  // 7. Wait satisfied -> <ch:worker> for agent waits, <sys kind="wait_satisfied"> otherwise
  if (kind === 'wait.satisfied') {
    const waitKind = nonEmpty(payload.waitKind) ?? nonEmpty(payload.targetKind) ?? '';
    const waitId =
      nonEmpty(payload.waitId) ??
      (item.dedupKey?.startsWith('wait:') ? item.dedupKey.slice(5) : null);
    if (waitKind === 'agent') {
      const workerActorId =
        nonEmpty(payload.targetId) ??
        nonEmpty(payload.targetActorId) ??
        nonEmpty(item.refId) ??
        sender;
      return renderWorkerReportEnvelope(workerActorId, ['wait', waitId]);
    }
    const target =
      nonEmpty(payload.targetId) ??
      nonEmpty(payload.target) ??
      (waitKind === 'owner' ? 'owner' : waitKind || nonEmpty(item.refId));
    return buildEnvelope(
      'sys',
      [
        ['kind', 'wait_satisfied'],
        ['target', target],
        ['ts', ts],
      ],
      body,
    );
  }

  // 8. External bridges / webhooks / pull & push watchers -> <ch:external>
  if (
    kind === 'external' ||
    kind.startsWith('external.') ||
    kind.startsWith('watcher.') ||
    payload.external === true
  ) {
    const src =
      nonEmpty(payload.src) ??
      nonEmpty(payload.source) ??
      nonEmpty(payload.bridge) ??
      nonEmpty(payload.channel) ??
      (sender || 'external');
    return buildEnvelope(
      'ch:external',
      [
        ['id', id],
        ['src', src],
        ['ts', ts],
      ],
      body,
    );
  }

  // 10. Scheduled self-timer -> <sys kind="timer">
  const isSelfSender = Boolean(sender && targetActorId && sender === targetActorId);
  const isScheduledTimer =
    kind === 'timer' ||
    (isSelfSender &&
      (payload._schedule !== undefined ||
        payload.scheduled === true ||
        (typeof item.deliverAt === 'number' &&
          typeof item.createdAt === 'number' &&
          item.deliverAt > item.createdAt)));
  if (isScheduledTimer) {
    const key = nonEmpty(payload.key) ?? nonEmpty(payload.scheduleKey) ?? nonEmpty(item.dedupKey);
    return buildEnvelope(
      'sys',
      [
        ['kind', 'timer'],
        ['id', id],
        ['key', key],
        ['ts', ts],
      ],
      body,
    );
  }

  // 11. Direct Owner input -> <ch:owner>
  if (isOwner) {
    return buildEnvelope(
      'ch:owner',
      [
        ['id', id],
        ['ts', ts],
        ['issue', issueId],
      ],
      body,
    );
  }

  // 12. Parent coordinator assignment, follow-up, or issue handoff -> <ch:parent>
  const actor = opts?.actor ?? null;
  const isFromParent = Boolean(
    (actor?.parentId && sender === actor.parentId) ||
      (actor && actor.kind !== 'root' && sender === 'root') ||
      ((kind === 'goal' || kind === 'delegate') && !isOwner),
  );
  if (isFromParent) {
    const parentIssues: string[] = [];
    if (issueId) parentIssues.push(issueId);
    if (Array.isArray(payload.issueIds)) {
      for (const rawId of payload.issueIds) {
        const cleaned = nonEmpty(rawId);
        if (cleaned && !parentIssues.includes(cleaned)) parentIssues.push(cleaned);
      }
    }
    const parentIssueAttr = parentIssues.length > 0 ? parentIssues.join(',') : null;
    const rawReturnRead = nonEmpty(payload.returnRead)?.toLowerCase() ?? null;
    const returnReadAttr =
      rawReturnRead === 'now' || rawReturnRead === 'soon' || rawReturnRead === 'next'
        ? rawReturnRead
        : null;
    return buildEnvelope(
      'ch:parent',
      [
        ['id', id],
        ['from', sender || actor?.parentId || 'parent'],
        ['ts', ts],
        ['issue', parentIssueAttr],
        ['return_read', returnReadAttr],
      ],
      body,
    );
  }

  // 13. Child / subordinate worker report -> <ch:worker>
  const senderActor = sender && opts?.store ? opts.store.actors.get(sender) : undefined;
  const isSystemSender =
    !sender || sender === 'harness' || sender === 'kernel' || sender === 'system';
  const isNonWorkerRouting =
    isSystemSender ||
    isTrustedOwnerSenderId(sender) ||
    isSelfSender ||
    isSyntheticInboxKind(kind);
  const isWorkerReport =
    kind === 'worker_completed' ||
    (!isNonWorkerRouting &&
      (senderActor?.kind === 'worker' ||
        (actor && senderActor?.parentId === actor.id) ||
        (actor?.kind === 'root' && sender !== actor.id) ||
        kind === 'message' ||
        kind === 'issue_say'));
  if (isWorkerReport) {
    return renderWorkerReportEnvelope(sender, ['issue', issueId]);
  }

  // 14. Other kernel / system control-plane events -> <sys>
  return buildEnvelope(
    'sys',
    [
      ['kind', kind || 'event'],
      ['id', id],
      ['ts', ts],
    ],
    body,
  );
}

/** Backwards-compatible alias routing directly through `formatChannelEnvelope()`. */
export function formatAgyInboxPromptItem(
  item: ChannelEnvelopeItem & { senderId: string; kind: string; refId: string | null; payload: Record<string, unknown> },
  expandedText: string,
  opts?: FormatAgyInboxPromptOptions,
): string {
  return formatChannelEnvelope(item, expandedText, opts);
}

// Reserve a readable receipt for every ordinary report before spending spare
// space on full reports. Protected traffic and mandatory receipts may exceed
// the budget. Never change the persisted payload or truncate a channel tag.
export function budgetInboxBatch(items: readonly ChannelEnvelopeItem[], parts: readonly string[]): string[] {
  let available = 24_000 - Math.max(0, parts.length - 1) * 2;
  if (parts.reduce((sum, part) => sum + part.length, 0) <= available) return [...parts];
  const receipts = parts.map((part, i) => {
    const item = items[i]!;
    let receipt = part;
    if (part.startsWith('<ch:worker ') && !isTrustedOwnerSenderId(item.senderId) &&
        item.readUrgency !== 'now' && item.readUrgency !== 'interrupt' &&
        item.kind !== 'alert' && item.kind !== 'engine_halt_alert') {
      const id = resolveAgyInboxItemId(item);
      const split = part.indexOf('\n');
      if (id && split > 0) {
        const header = part.slice(0, split).replace(/ (?:id|ctx|ts)="[^"]*"/g, '');
        const raw = part.slice(split + 1, part.lastIndexOf('\n'));
        const body = collapseReportEmbeds(raw, true).replace(/\s+/g, ' ').trim();
        if (body.length > 84 || raw.includes('&lt;embed id="')) {
          const head = body.slice(0, isHighSurrogate(body.charCodeAt(39)) ? 39 : 40);
          const tail = body.slice(isLowSurrogate(body.charCodeAt(body.length - 40)) ? -39 : -40);
          const excerpt = body.length > 84 ? `${head} … ${tail}` : body;
          const short = `${header}${excerpt} [ctx show ${id}]</ch:worker>`;
          if (short.length < part.length) receipt = short;
        }
      }
    }
    available -= receipt.length;
    return receipt;
  });
  return receipts.map((receipt, i) => {
    const cost = parts[i]!.length - receipt.length;
    if (cost > available) return receipt;
    available -= cost;
    return parts[i]!;
  });
}

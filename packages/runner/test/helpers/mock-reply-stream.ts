import {
  groupOwnerThreads,
  INTERNAL_WORKLOG_META,
  type LiveEventPublisher,
  type TurnMainInputInboxCandidate,
} from '../../src/boundary-client.ts';
import { isOwnerInboxMessage } from '../../../platform/src/index.ts';

const ISSUE_ID_RE = /^I\d+$/i;
const RELEASE_CANARY_ID = 'release-canary';
const MAX_POST_STREAM_JSON_CHARS = 262_144;
const ALLOWED_USER_POST_KINDS = new Set(['message', 'issue_say', 'user_message']);

const OPEN_THOUGHT_TAG_RE =
  /^(?:<(?:think|thought|thinking|reasoning)\b[^>]*>|<\|\s*(?:thought|thinking|think)\s*\|>)/i;
const CLOSE_THOUGHT_TAG_RE =
  /^(?:<\/(?:think|thought|thinking|reasoning)\s*>|<\|\/\s*(?:thought|thinking|think)\s*\|>)/i;
const CLOSE_THOUGHT_ANYWHERE_RE =
  /<\/(?:think|thought|thinking|reasoning)\s*>|<\|\/\s*(?:thought|thinking|think)\s*\|>/i;
const FORBIDDEN_INTERNAL_TAG_RE =
  /<(?:tool_call|function_call|function_calls|invoke|ch:(?:owner|parent|worker|dream|external)|world|world-delta|sys|compact-handoff|leaf-system-context|memory|recovery-notice)\b/i;

function normalizeIssueRef(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return ISSUE_ID_RE.test(trimmed) ? trimmed.toUpperCase() : null;
}

function isUserRecipientList(rawTo: string): boolean {
  return rawTo
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .some((part) => part === 'user' || part === 'owner');
}

function isTrailingIncompleteTag(tail: string, maxLen = 48): boolean {
  return tail.length > 0 && tail.length <= maxLen && /^<[\w|:/=-]*$/.test(tail);
}

interface ParsedPostStreamArgs {
  fields: Record<string, string | null>;
  completedFields: Set<string>;
  pendingField?: string;
  objectComplete: boolean;
}

function isJsonWs(ch: string): boolean {
  return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t';
}

function isHex4(raw: string): boolean {
  if (raw.length !== 4) return false;
  for (let i = 0; i < 4; i += 1) {
    const c = raw.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
    if (!ok) return false;
  }
  return true;
}

function decodeSimpleEscape(esc: string): string {
  switch (esc) {
    case '"': return '"';
    case '\\': return '\\';
    case '/': return '/';
    case 'b': return '\b';
    case 'f': return '\f';
    case 'n': return '\n';
    case 'r': return '\r';
    case 't': return '\t';
    default: return esc;
  }
}

type PostJsonParserState =
  | 'before_obj'
  | 'expect_key_or_end'
  | 'in_string'
  | 'expect_colon'
  | 'expect_value'
  | 'in_null'
  | 'skip_composite'
  | 'skip_primitive'
  | 'done'
  | 'invalid';

/**
 * O(1)-per-chunk incremental parser for top-level string/null fields of a streaming `post`
 * tool JSON object. Holds back incomplete trailing escape sequences (`\`, `\u123`) and lone
 * high surrogates across chunk boundaries so streamed `body` slices never emit corrupted characters.
 */
export class StreamingPostToolJsonParser {
  readonly fields: Record<string, string | null> = {};
  readonly completedFields = new Set<string>();
  pendingField: string | undefined = undefined;
  objectComplete = false;

  private state: PostJsonParserState = 'before_obj';
  private strTarget: 'key' | 'val' | 'skip' = 'key';
  private currentKey = '';
  private strText = '';
  private strEscBuf = '';
  private strHighSurrogate = '';
  private nullMatched = 0;
  private compDepth = 0;
  private compInStr = false;
  private compEscaped = false;

  private emitStrChunk(text: string): void {
    if (!text || this.strTarget === 'skip') return;
    this.strText += text;
    if (this.strTarget === 'key') {
      this.pendingField = this.strText;
    } else {
      this.fields[this.currentKey] = this.strText;
    }
  }

  private flushRawHighSurrogate(): void {
    if (this.strHighSurrogate) {
      const ch = this.strHighSurrogate;
      this.strHighSurrogate = '';
      this.emitStrChunk(ch);
    }
  }

  private finishString(): void {
    this.flushRawHighSurrogate();
    this.strEscBuf = '';
    if (this.strTarget === 'key') {
      this.currentKey = this.strText;
      this.pendingField = this.strText;
      this.state = 'expect_colon';
    } else if (this.strTarget === 'val') {
      this.fields[this.currentKey] = this.strText;
      this.completedFields.add(this.currentKey);
      this.pendingField = undefined;
      this.state = 'expect_key_or_end';
    } else {
      this.completedFields.add(this.currentKey);
      this.pendingField = undefined;
      this.state = 'expect_key_or_end';
    }
    this.strText = '';
  }

  private feedStringChar(ch: string): void {
    if (this.strEscBuf.length > 0) {
      // Holding a decoded high surrogate `\uD800..\uDBFF` (len 6..11) waiting for possible `\uDC00..\uDFFF`.
      if (this.strEscBuf.length >= 6) {
        const highCode = Number.parseInt(this.strEscBuf.slice(2, 6), 16);
        if (this.strEscBuf.length === 6) {
          if (ch === '\\') {
            this.strEscBuf += ch;
            return;
          }
          this.strEscBuf = '';
          this.flushRawHighSurrogate();
          this.emitStrChunk(String.fromCharCode(highCode));
          this.feedStringChar(ch);
          return;
        }
        if (this.strEscBuf.length === 7) {
          if (ch === 'u') {
            this.strEscBuf += ch;
            return;
          }
          this.strEscBuf = '\\';
          this.flushRawHighSurrogate();
          this.emitStrChunk(String.fromCharCode(highCode));
          this.feedStringChar(ch);
          return;
        }
        this.strEscBuf += ch;
        if (this.strEscBuf.length < 12) return;
        const lowHex = this.strEscBuf.slice(8, 12);
        this.strEscBuf = '';
        this.flushRawHighSurrogate();
        if (isHex4(lowHex)) {
          const low = Number.parseInt(lowHex, 16);
          if (low >= 0xdc00 && low <= 0xdfff) {
            this.emitStrChunk(String.fromCharCode(highCode, low));
            return;
          }
          this.emitStrChunk(String.fromCharCode(highCode));
          if (low >= 0xd800 && low <= 0xdbff) {
            this.strEscBuf = `\\u${lowHex}`;
          } else {
            this.emitStrChunk(String.fromCharCode(low));
          }
          return;
        }
        this.emitStrChunk(String.fromCharCode(highCode));
        this.emitStrChunk('u');
        for (let k = 0; k < lowHex.length; k += 1) {
          if (this.state !== 'in_string') return;
          this.feedStringChar(lowHex[k]!);
        }
        return;
      }

      if (this.strEscBuf === '\\') {
        if (ch === 'u') {
          this.strEscBuf = '\\u';
          return;
        }
        this.strEscBuf = '';
        this.flushRawHighSurrogate();
        this.emitStrChunk(decodeSimpleEscape(ch));
        return;
      }

      // Accumulating `\uXXXX` (len 2..5)
      this.strEscBuf += ch;
      if (this.strEscBuf.length < 6) return;
      const hex = this.strEscBuf.slice(2, 6);
      if (!isHex4(hex)) {
        this.strEscBuf = '';
        this.flushRawHighSurrogate();
        this.emitStrChunk('u');
        for (let k = 0; k < hex.length; k += 1) {
          if (this.state !== 'in_string') return;
          this.feedStringChar(hex[k]!);
        }
        return;
      }
      const code = Number.parseInt(hex, 16);
      if (code >= 0xd800 && code <= 0xdbff) {
        // Hold back high surrogate until we know whether a low surrogate `\uXXXX` follows.
        return;
      }
      this.strEscBuf = '';
      this.flushRawHighSurrogate();
      this.emitStrChunk(String.fromCharCode(code));
      return;
    }

    if (ch === '"') {
      this.finishString();
      return;
    }
    if (ch === '\\') {
      this.flushRawHighSurrogate();
      this.strEscBuf = '\\';
      return;
    }
    const code = ch.charCodeAt(0);
    if (this.strHighSurrogate) {
      if (code >= 0xd800 && code <= 0xdbff) {
        this.emitStrChunk(this.strHighSurrogate);
        this.strHighSurrogate = ch;
      } else {
        const pair = this.strHighSurrogate + ch;
        this.strHighSurrogate = '';
        this.emitStrChunk(pair);
      }
      return;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      this.strHighSurrogate = ch;
      return;
    }
    this.emitStrChunk(ch);
  }

  push(delta: string): void {
    const len = delta.length;
    let i = 0;
    while (i < len && this.state !== 'done' && this.state !== 'invalid') {
      if (this.state === 'in_string') {
        if (this.strEscBuf.length === 0 && !this.strHighSurrogate) {
          const runStart = i;
          while (i < len) {
            const c = delta.charCodeAt(i);
            if (c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdbff)) break;
            i += 1;
          }
          if (i > runStart) {
            this.emitStrChunk(delta.slice(runStart, i));
            continue;
          }
        }
        this.feedStringChar(delta[i]!);
        i += 1;
        continue;
      }

      const ch = delta[i]!;
      switch (this.state) {
        case 'before_obj':
          if (isJsonWs(ch)) {
            i += 1;
          } else if (ch === '{') {
            this.state = 'expect_key_or_end';
            i += 1;
          } else {
            this.state = 'invalid';
          }
          break;
        case 'expect_key_or_end':
          if (isJsonWs(ch) || ch === ',') {
            i += 1;
          } else if (ch === '}') {
            this.objectComplete = true;
            this.pendingField = undefined;
            this.state = 'done';
            i += 1;
          } else if (ch === '"') {
            this.strTarget = 'key';
            this.strText = '';
            this.strEscBuf = '';
            this.strHighSurrogate = '';
            this.pendingField = '';
            this.state = 'in_string';
            i += 1;
          } else {
            this.state = 'invalid';
          }
          break;
        case 'expect_colon':
          if (isJsonWs(ch)) {
            i += 1;
          } else if (ch === ':') {
            this.state = 'expect_value';
            i += 1;
          } else {
            this.state = 'invalid';
          }
          break;
        case 'expect_value':
          if (isJsonWs(ch)) {
            i += 1;
          } else if (ch === '"') {
            this.strTarget = 'val';
            this.strText = '';
            this.strEscBuf = '';
            this.strHighSurrogate = '';
            this.fields[this.currentKey] = '';
            this.state = 'in_string';
            i += 1;
          } else if (ch === 'n') {
            this.nullMatched = 1;
            this.state = 'in_null';
            i += 1;
          } else if (ch === '{' || ch === '[') {
            this.compDepth = 1;
            this.compInStr = false;
            this.compEscaped = false;
            this.state = 'skip_composite';
            i += 1;
          } else {
            this.state = 'skip_primitive';
            i += 1;
          }
          break;
        case 'in_null': {
          const target = 'null';
          if (ch === target[this.nullMatched]) {
            this.nullMatched += 1;
            i += 1;
            if (this.nullMatched === 4) {
              this.fields[this.currentKey] = null;
              this.completedFields.add(this.currentKey);
              this.pendingField = undefined;
              this.state = 'expect_key_or_end';
            }
          } else {
            this.state = 'skip_primitive';
          }
          break;
        }
        case 'skip_composite':
          i += 1;
          if (this.compInStr) {
            if (this.compEscaped) this.compEscaped = false;
            else if (ch === '\\') this.compEscaped = true;
            else if (ch === '"') this.compInStr = false;
          } else if (ch === '"') {
            this.compInStr = true;
          } else if (ch === '{' || ch === '[') {
            this.compDepth += 1;
          } else if (ch === '}' || ch === ']') {
            this.compDepth -= 1;
            if (this.compDepth === 0) {
              this.completedFields.add(this.currentKey);
              this.pendingField = undefined;
              this.state = 'expect_key_or_end';
            }
          }
          break;
        case 'skip_primitive':
          if (ch === ',' || ch === '}' || isJsonWs(ch)) {
            this.completedFields.add(this.currentKey);
            this.pendingField = undefined;
            this.state = 'expect_key_or_end';
          } else {
            i += 1;
          }
          break;
      }
    }
  }

  snapshot(): ParsedPostStreamArgs {
    return {
      fields: this.fields,
      completedFields: this.completedFields,
      pendingField: this.pendingField,
      objectComplete: this.objectComplete,
    };
  }
}

/**
 * Incrementally decodes top-level string/null fields of a streaming `post` tool JSON object.
 * Safely holds back incomplete trailing escape sequences (`\`, `\u123`) and lone high surrogates
 * across chunk boundaries so streamed `body` slices never emit corrupted characters.
 */
export function parseStreamingPostToolJson(raw: string): ParsedPostStreamArgs {
  const parser = new StreamingPostToolJsonParser();
  parser.push(raw);
  return parser.snapshot();
}

export function resolveSingleActiveOwnerReplyThread(
  peekedInbox: readonly (TurnMainInputInboxCandidate & { kind?: string })[],
  isSyntheticKind: (kind: string) => boolean,
): { hasSingleOwnerThread: boolean; issueId: string | null } {
  const active = peekedInbox.filter(
    (item) => item.payload?.cc !== true && !isSyntheticKind(item.kind ?? ''),
  );
  if (active.length === 0) return { hasSingleOwnerThread: false, issueId: null };
  if (!active.every((item) => isOwnerInboxMessage({ senderId: item.senderId, kind: item.kind }))) {
    return { hasSingleOwnerThread: false, issueId: null };
  }
  const threads = groupOwnerThreads(active);
  if (threads.size !== 1) return { hasSingleOwnerThread: false, issueId: null };
  const [issueId] = threads.keys();
  return { hasSingleOwnerThread: issueId !== undefined, issueId: issueId ?? null };
}

export interface SessionToolCallMetaEntry {
  readonly entryKind?: string | null;
  readonly kind?: string | null;
  readonly meta?: Record<string, unknown> | null;
}

/**
 * Returns true if active session history for the current API model has already
 * observed at least one structured tool call. Used to disable optimistic
 * plain-text reply streaming on local endpoints once tool calling is proven.
 */
export function hasObservedApiSessionToolCall(
  entries: readonly SessionToolCallMetaEntry[],
  currentModel: string,
): boolean {
  for (const entry of entries) {
    if (entry.entryKind !== 'assistant' && entry.kind !== 'assistant') continue;
    const meta = entry.meta;
    if (!meta || meta.runtimeMode !== 'api') continue;
    if (typeof meta.model === 'string' && meta.model !== currentModel) continue;
    if (Array.isArray(meta.toolCalls) && meta.toolCalls.length > 0) {
      return true;
    }
  }
  return false;
}

type PostTarget =
  | { status: 'ignored' | 'pending' | 'suppressed' }
  | { status: 'resolved'; issueId: string | null };

function resolvePostTarget(
  { fields, completedFields, pendingField, objectComplete }: ParsedPostStreamArgs,
  defaultIssueId: string | null,
): PostTarget {
  if (!completedFields.has('to')) {
    return { status: !objectComplete && typeof fields.body === 'string' ? 'pending' : 'ignored' };
  }
  if (typeof fields.to !== 'string' || !isUserRecipientList(fields.to)) return { status: 'ignored' };

  const kind = completedFields.has('kind') && pendingField !== 'kind' ? fields.kind?.trim().toLowerCase() : undefined;
  if (fields.when?.trim() || (kind && !ALLOWED_USER_POST_KINDS.has(kind))) return { status: 'suppressed' };
  // Match the field name exactly. A partial "read" key can also start with "re".
  if (pendingField === 'refId' || pendingField === 'issueId') return { status: 'pending' };

  const issueId = normalizeIssueRef(fields.issueId);
  const refId = normalizeIssueRef(fields.refId);
  if (
    (fields.issueId?.trim() && !issueId) ||
    (fields.refId?.trim() && !refId) ||
    (issueId && refId && issueId !== refId)
  ) {
    return { status: 'pending' };
  }
  const explicitIssue = refId ?? issueId;
  // A body can precede both routing fields. Only a closed object can default
  // an omitted kind to message. An issue_say always needs its own complete ID.
  if (!explicitIssue && (kind === 'issue_say' || (!kind && !objectComplete))) return { status: 'pending' };
  return { status: 'resolved', issueId: explicitIssue ?? defaultIssueId };
}

interface PostCallStreamState {
  tool?: string;
  rawLen: number;
  pendingBeforeTool: string;
  parser: StreamingPostToolJsonParser;
  emittedLen: number;
  target: PostTarget;
}

export interface ApiReplyStreamProjectorOptions {
  live: LiveEventPublisher;
  actorId: string;
  actorKind?: string | null;
  isHandshake: boolean;
  defaultReplyIssueId: string | null;
  canStreamPlainTextStep: () => boolean;
}

export class ApiReplyStreamProjector {
  private readonly live: LiveEventPublisher;
  private readonly actorId: string;
  private readonly actorKind: string;
  private readonly isHandshake: boolean;
  private readonly defaultReplyIssueId: string | null;
  private readonly canStreamPlainTextStep: () => boolean;

  private plainTextAllowed = false;
  private plainTextAborted = false;
  private plainTextStarted = false;
  private plainTextEmittedAny = false;
  private plainTextInThought = false;
  private plainTextPending = '';
  private plainTextRawOutsideThought = '';
  private plainTextVisible = '';
  private readonly postCalls = new Map<string, PostCallStreamState>();
  private readonly visibleByIssue = new Map<string | null, string>();

  constructor(opts: ApiReplyStreamProjectorOptions) {
    this.live = opts.live;
    this.actorId = opts.actorId;
    this.actorKind = (opts.actorKind ?? '').trim().toLowerCase();
    this.isHandshake = opts.isHandshake;
    this.defaultReplyIssueId = opts.defaultReplyIssueId;
    this.canStreamPlainTextStep = opts.canStreamPlainTextStep;
  }

  resetForStep(): void {
    this.plainTextAllowed = this.canStreamPlainTextStep();
    this.plainTextAborted = false;
    this.plainTextStarted = false;
    this.plainTextEmittedAny = false;
    this.plainTextInThought = false;
    this.plainTextPending = '';
    this.plainTextRawOutsideThought = '';
    this.plainTextVisible = '';
    this.postCalls.clear();
    this.visibleByIssue.clear();
  }

  onStreamReset(): void {
    this.plainTextAllowed = this.canStreamPlainTextStep();
    this.plainTextAborted = false;
    this.plainTextStarted = false;
    this.plainTextEmittedAny = false;
    this.plainTextInThought = false;
    this.plainTextPending = '';
    this.plainTextRawOutsideThought = '';
    this.plainTextVisible = '';
    this.postCalls.clear();
    this.visibleByIssue.clear();
    this.live.resetStream();
  }

  onThinkingDelta(text: string): void {
    this.live.emitDelta('thinking', text);
  }

  onTextDelta(text: string): void {
    if (!text) return;
    if (!this.plainTextAllowed || this.plainTextAborted) {
      this.live.emitDelta('token', text, INTERNAL_WORKLOG_META);
      return;
    }

    this.plainTextPending += text;
    while (this.plainTextPending.length > 0) {
      if (this.plainTextInThought) {
        const closeHit = CLOSE_THOUGHT_ANYWHERE_RE.exec(this.plainTextPending);
        if (closeHit && closeHit.index !== undefined) {
          const thoughtChunk = this.plainTextPending.slice(0, closeHit.index);
          if (thoughtChunk) this.live.emitDelta('thinking', thoughtChunk);
          this.plainTextPending = this.plainTextPending.slice(closeHit.index + closeHit[0].length);
          this.plainTextInThought = false;
          continue;
        }
        const lastLt = this.plainTextPending.lastIndexOf('<');
        if (lastLt >= 0 && isTrailingIncompleteTag(this.plainTextPending.slice(lastLt), 24)) {
          const safeThought = this.plainTextPending.slice(0, lastLt);
          if (safeThought) this.live.emitDelta('thinking', safeThought);
          this.plainTextPending = this.plainTextPending.slice(lastLt);
        } else {
          this.live.emitDelta('thinking', this.plainTextPending);
          this.plainTextPending = '';
        }
        return;
      }

      const ltIdx = this.plainTextPending.indexOf('<');
      if (ltIdx < 0) {
        this.emitPlainVisibleChunk(this.plainTextPending);
        this.plainTextPending = '';
        return;
      }
      if (ltIdx > 0) {
        this.emitPlainVisibleChunk(this.plainTextPending.slice(0, ltIdx));
        this.plainTextPending = this.plainTextPending.slice(ltIdx);
      }

      const openMatch = OPEN_THOUGHT_TAG_RE.exec(this.plainTextPending);
      if (openMatch) {
        this.plainTextPending = this.plainTextPending.slice(openMatch[0].length);
        this.plainTextInThought = true;
        continue;
      }

      if (!this.plainTextStarted) {
        const strayClose = CLOSE_THOUGHT_TAG_RE.exec(this.plainTextPending);
        if (strayClose) {
          this.plainTextPending = this.plainTextPending.slice(strayClose[0].length);
          continue;
        }
      }

      if (FORBIDDEN_INTERNAL_TAG_RE.test(this.plainTextPending)) {
        this.abortPlainTextStream(this.plainTextPending);
        this.plainTextPending = '';
        return;
      }

      if (isTrailingIncompleteTag(this.plainTextPending, 48)) {
        return;
      }

      // Literal `<` (e.g. `a < b` or harmless markdown `<code>`)
      this.emitPlainVisibleChunk('<');
      this.plainTextPending = this.plainTextPending.slice(1);
    }
  }

  onToolCallDelta(callId: string, tool: string | undefined, argsDelta: string): void {
    if (this.plainTextAllowed && !this.plainTextAborted) {
      this.abortPlainTextStream('');
    }
    if (
      this.isHandshake ||
      this.actorId === RELEASE_CANARY_ID ||
      (this.actorKind !== 'root')
    ) {
      return;
    }

    const key = callId || '__default_post_call__';
    let state = this.postCalls.get(key);
    if (!state) {
      state = {
        rawLen: 0,
        pendingBeforeTool: '',
        parser: new StreamingPostToolJsonParser(),
        emittedLen: 0,
        target: { status: 'ignored' },
      };
      this.postCalls.set(key, state);
    }
    if (typeof tool === 'string' && tool.trim()) {
      state.tool = tool.trim();
    }
    if (state.target.status === 'suppressed' || (state.tool !== undefined && state.tool !== 'post')) {
      state.pendingBeforeTool = '';
      return;
    }
    if (state.rawLen + argsDelta.length > MAX_POST_STREAM_JSON_CHARS) {
      state.target = { status: 'suppressed' };
      state.pendingBeforeTool = '';
      return;
    }
    state.rawLen += argsDelta.length;
    if (state.tool !== 'post') {
      state.pendingBeforeTool += argsDelta;
      return;
    }
    if (state.pendingBeforeTool) {
      state.parser.push(state.pendingBeforeTool);
      state.pendingBeforeTool = '';
    }
    if (argsDelta) {
      state.parser.push(argsDelta);
    }

    const parsed = state.parser.snapshot();
    const previous = state.target;
    const target = resolvePostTarget(parsed, this.defaultReplyIssueId);
    state.target = target;
    if (
      state.emittedLen > 0 &&
      previous.status === 'resolved' &&
      (target.status !== 'resolved' || target.issueId !== previous.issueId)
    ) {
      this.live.resetStream();
      this.visibleByIssue.delete(previous.issueId);
      state.emittedLen = 0;
    }
    if (target.status !== 'resolved') return;
    const decodedBody = parsed.fields.body ?? '';
    if (decodedBody.length > state.emittedLen) {
      const delta = decodedBody.slice(state.emittedLen);
      state.emittedLen = decodedBody.length;
      this.visibleByIssue.set(target.issueId, decodedBody);
      this.live.emitDelta('token', delta, this.buildReplyMeta(target.issueId));
    }
  }

  getVisiblePartial(issueId: string | null): string {
    return this.visibleByIssue.get(issueId) ?? '';
  }

  /** Only an exact visible draft is safe when another post has an unknown or different destination. */
  blocksStopFallback(issueId: string | null): boolean {
    for (const { target } of this.postCalls.values()) {
      if (target.status === 'pending' || (target.status === 'resolved' && target.issueId !== issueId)) return true;
    }
    return false;
  }

  private emitPlainVisibleChunk(chunk: string): void {
    if (!chunk) return;
    this.plainTextRawOutsideThought += chunk;
    if (FORBIDDEN_INTERNAL_TAG_RE.test(this.plainTextRawOutsideThought)) {
      this.abortPlainTextStream(chunk);
      return;
    }
    const text = this.plainTextStarted ? chunk : chunk.trimStart();
    if (!text) return;
    this.plainTextStarted = true;
    this.plainTextEmittedAny = true;
    this.plainTextVisible += text;
    this.visibleByIssue.set(this.defaultReplyIssueId, this.plainTextVisible);
    this.live.emitDelta('token', text, this.buildReplyMeta(this.defaultReplyIssueId));
  }

  private abortPlainTextStream(fallbackWorklogChunk: string): void {
    this.plainTextAborted = true;
    this.plainTextPending = '';
    this.plainTextVisible = '';
    this.visibleByIssue.delete(this.defaultReplyIssueId);
    if (this.plainTextEmittedAny) {
      this.plainTextEmittedAny = false;
      this.live.resetStream();
    }
    if (fallbackWorklogChunk) {
      this.live.emitDelta('token', fallbackWorklogChunk, INTERNAL_WORKLOG_META);
    }
  }

  private buildReplyMeta(issueId: string | null): Record<string, unknown> {
    const liveIssue = this.live.getIssueId();
    if (issueId === liveIssue) return { channel: 'reply' };
    return issueId !== null && this.live.getMainInputSeq() !== undefined
      ? { channel: 'reply', issueId, mainInputSeq: null }
      : { channel: 'reply', issueId };
  }
}

// One observer per Leaf turn. Nothing here supplies inputs to the model.
import { createHash } from 'node:crypto';
import type { RawRecord, RuntimeEventBody } from '../../harness/src/index.ts';
import { writeTraceBlobAtomicAsync } from '../../kernel/src/store/cas.ts';
import type { BoundaryMessageInput, InboxPostInput } from '../../kernel/src/client.ts';
import { neutralizeChannelEnvelopeTags, redactSecretValue } from '../../platform/src/index.ts';
import {
  contextSections, escapeXmlAttr, TRACE_TEXT_REF, type ActorRecord, type ContextBlob, type ContextSizes,
  type ExpandEmbedsResult, type InboxRecord, type TraceEmbed, type TraceMemories,
  type TraceRequest, type TraceStep, type TraceSummary, type TurnContextManifest,
  type TraceHarnessSnapshot,
} from '../../store/src/index.ts';
import type { ModelRequest, ModelResponse, StreamEvent } from './pi-core/provider.ts';
import { estimateTokens } from './pi-core/freeze.ts';

type RequestInputs = Omit<TraceRequest, 'steps' | 'sizes' | 'at' | 'response'>;
const emptyMemory = (): TraceMemories => ({ block: null, included: [], excluded: [] });
const measure = (text: string) => ({ chars: text.length, estimatedTokens: estimateTokens(text) });

function previewText(value: unknown, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  return String(redactSecretValue(text)).slice(0, 240);
}

function triggerPreview(requests: readonly TraceRequest[]): string {
  for (let i = requests.length - 1; i >= 0; i--) {
    const request = requests[i]!;
    const messages = request.historyAndTools.messages;
    for (let j = messages.length - 1; j >= 0; j--) {
      const message = messages[j]!;
      if (message.role === 'user') {
        let content = message.content;
        // Native CLI prompts carry the frozen system/world/handoff blocks in
        // the same user string. Strip only exact observer anchors so the
        // preview points at the actual trigger instead of the prompt header.
        for (const anchor of [request.systemPrompt, request.worldSnapshot, request.compactHandoff]) {
          if (anchor) content = content.replace(anchor, '');
        }
        content = content
          .replace(/<leaf-system-context>[\s\S]*?<\/leaf-system-context>/g, '')
          .replace(/<compact-handoff>[\s\S]*?<\/compact-handoff>/g, '')
          .replace(/<session-continuity-recovery\b[^>]*>[\s\S]*?<\/session-continuity-recovery>/g, '')
          .replace(/<(?:memory|memory-delta|world|world-delta)\b[^>]*\/>/g, '')
          .replace(/<(?:memory|memory-delta|world|world-delta)\b[^>]*>[\s\S]*?<\/(?:memory|memory-delta|world|world-delta)>/g, '')
          .replace(/<sys\b[^>]*\bkind="compact_hint"[^>]*>[\s\S]*?<\/sys>/gi, '')
          .replace(/<harness-compact-hint\b[^>]*>[\s\S]*?<\/harness-compact-hint>/gi, '');
        const preview = previewText(content);
        if (preview) return preview;
      }
    }
  }
  return '';
}

function commonPrefixLen(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

function commonSuffixLen(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)) i += 1;
  return i;
}

function findMatchingCloseIndex(
  text: string,
  fromIndex: number,
  closeMarker: string,
  openToken: string,
  remainingBody: string,
): number {
  if (!remainingBody.includes(openToken)) {
    return text.indexOf(closeMarker, fromIndex);
  }
  const closeTag = openToken === '&lt;embed ' ? '&lt;/embed>' : '</embed>';
  let depth = 1;
  let pos = fromIndex;
  let balancedIdx = -1;
  const candidates: number[] = [];
  while (pos < text.length) {
    const nextOpen = text.indexOf(openToken, pos);
    const nextClose = text.indexOf(closeTag, pos);
    if (nextClose < 0) break;
    if (nextOpen >= 0 && nextOpen < nextClose) {
      depth += 1;
      pos = nextOpen + openToken.length;
    } else {
      const markerStart = nextClose + closeTag.length - closeMarker.length;
      if (markerStart >= fromIndex && text.startsWith(closeMarker, markerStart)) {
        candidates.push(markerStart);
        if (depth === 1) {
          balancedIdx = markerStart;
          break;
        }
      }
      depth = Math.max(0, depth - 1);
      pos = nextClose + closeTag.length;
    }
  }
  if (balancedIdx >= 0) return balancedIdx;
  let bestIdx = -1;
  let bestLen = 0;
  for (const idx of candidates) {
    const len = commonSuffixLen(text.slice(fromIndex, idx), remainingBody);
    if (len > bestLen) {
      bestLen = len;
      bestIdx = idx;
    }
  }
  return bestIdx >= 0 ? bestIdx : text.indexOf(closeMarker, fromIndex);
}

function resolveTraceEmbedText(item: TraceEmbed, haystacks: readonly string[]): string | null {
  const candidates = item.received
    ? [item.received]
    : [item.expanded, neutralizeChannelEnvelopeTags(item.expanded)];
  for (const candidate of candidates) {
    if (candidate && haystacks.some(h => h.includes(candidate))) return candidate;
  }
  return null;
}

function measureHistory(history: string, { messages, tools }: TraceRequest['historyAndTools']) {
  if (tools?.length) history += JSON.stringify(tools);
  for (const { role: _role, content: _content, ...rest } of messages) {
    if (Object.keys(rest).length) history += JSON.stringify(rest);
  }
  return measure(history);
}

// Pi replays previous Leaf turns inside user messages, even when this
// TurnTrace only observed the latest delta. Partition a copy for sizing,
// leaving the normalized transcript and original wire payload untouched.
function measureProviderContext(input: RequestInputs) {
  const system = [input.systemPrompt ?? ''];
  let instructions = input.systemPrompt ?? '';
  const memory: string[] = [], world: string[] = [], handoff: string[] = [], embeds: string[] = [];
  function takeEmbeds(text: string) {
    // As with expansion metadata, count the outer body once, including any
    // nested references. Keep the envelope and truncation notices in place.
    let depth = 0, start = 0, cursor = 0, rest = '';
    for (const tag of text.matchAll(/(?:<|&lt;)(\/?embed)(?:\s+[^>]*?)?>/g)) {
      if (tag[1] === 'embed') {
        if (depth++ === 0) start = tag.index + tag[0].length;
      } else if (depth && --depth === 0) {
        const body = text.slice(start, tag.index);
        const offset = start + (/^\r?\n/.exec(body)?.[0].length ?? 0);
        const visible = text.slice(offset, tag.index).replace(/\r?\n(?:\[embed truncated at [^\n]+\]\r?\n)?$/, '');
        if (!visible) continue;
        embeds.push(visible);
        rest += text.slice(cursor, offset);
        cursor = offset + visible.length;
      }
    }
    return rest + text.slice(cursor);
  }
  const history = input.historyAndTools.messages.map(({ role, content }) => {
    if (role !== 'user') return content;
    // Match complete control blocks, never tag names quoted by the prompt
    // guide or serialized inside a tool result.
    const blocks = /(?:^|(?<=>))<(leaf-system-context|compact-handoff|world(?:-delta)?|memory(?:-delta)?|ch:[\w-]+|session-continuity-recovery)(?=[\s/>])[^>]*?(?:\/>|>[\s\S]*?<\/\1>)/gm;
    return takeEmbeds(content.replace(blocks, (block, name: string) => {
      if (name === 'leaf-system-context') {
        system.push(block);
        const pins = input.memories.block;
        if (pins && block.includes(pins)) {
          memory.push(pins);
          instructions += block.replace(pins, '');
        } else {
          instructions += block.replace(/(?<!`)<(memory|user-profile)>[\s\S]*?<\/\1>/g, (part: string) => {
            memory.push(part);
            return '';
          });
        }
      } else if (name === 'compact-handoff') handoff.push(block);
      else if (name.startsWith('world')) world.push(block);
      else if (name.startsWith('memory')) memory.push(block);
      else return block;
      return '';
    }));
  }).join('\n');
  const fullHandoff = handoff.join('');
  const worldSnapshot = world.join('');
  const memoryBlock = memory.join('');
  const handoffText = takeEmbeds(fullHandoff);
  return {
    systemPrompt: system.filter(Boolean).join('\n'),
    worldSnapshot: worldSnapshot || null, compactHandoff: fullHandoff || null,
    memories: {
      ...(input.memories.block && memory.includes(input.memories.block) ? input.memories : emptyMemory()),
      block: memoryBlock || null,
    },
    sizes: {
      system: measure(instructions), memory: measure(memoryBlock), world: measure(worldSnapshot),
      handoff: measure(handoffText), embed: measure(embeds.join('')), history: measureHistory(history, input.historyAndTools),
    },
  };
}

// Count the injected text once. An expanded handoff can itself contain
// references, and a CLI dispatch includes the system block in the user input.
function measureContext(input: RequestInputs): ContextSizes {
  const { messages } = input.historyAndTools;
  let history = messages.map(m => m.content).join('\n');
  const system = input.systemPrompt ?? '';
  const memory = input.memories.block ?? '';
  const world = input.worldSnapshot ?? '';
  let handoff = input.compactHandoff ?? '';
  if (input.mode === 'cli' && system) history = history.replace(system, '');
  if (world) history = history.replace(world, '');
  if (handoff) history = history.replace(handoff, '');
  let embeds = '';
  for (const item of input.embeds) {
    const text = resolveTraceEmbedText(item, [handoff, history]);
    if (!text) continue;
    const inHandoff = handoff.includes(text);
    if (!inHandoff && !history.includes(text)) continue;
    // Count only the emitted body. Nested references are already included
    // in their parent's expandedChars. A receipt may omit the body entirely.
    let cursor = 0;
    let rest = text;
    for (const ref of item.stats.references) {
      if (ref.depth !== 0 || !ref.expandedChars || !['expanded', 'truncated'].includes(ref.status)) continue;
      const open = item.expanded.indexOf(`<embed id="${escapeXmlAttr(ref.id)}" `, cursor);
      if (open < 0) continue;
      const openEnd = item.expanded.indexOf('>\n', open);
      if (openEnd < 0) continue;
      const start = openEnd + 2;
      cursor = start + ref.expandedChars;
      const block = item.expanded.slice(open, cursor);
      const header = item.expanded.slice(open, start);
      const escapedBlock = neutralizeChannelEnvelopeTags(block);
      if (rest.includes(block)) {
        rest = rest.replace(block, () => header);
        embeds += block.slice(header.length);
        continue;
      }
      if (rest.includes(escapedBlock)) {
        const prefix = neutralizeChannelEnvelopeTags(header);
        rest = rest.replace(escapedBlock, () => prefix);
        embeds += escapedBlock.slice(prefix.length);
        continue;
      }
      // Fallback when an overflow valve sliced the middle out of an expanded
      // <embed> (raw or neutralized to &lt;embed): attribute only the visible
      // surviving head/tail body slices to `embed` and keep valve notices in history.
      const closeEnd = item.expanded.indexOf('\n</embed>', cursor);
      const closeMarkerRaw = closeEnd >= 0
        ? item.expanded.slice(cursor, closeEnd + '\n</embed>'.length)
        : '\n</embed>';
      const escapedHeader = neutralizeChannelEnvelopeTags(header);
      const escapedClose = neutralizeChannelEnvelopeTags(closeMarkerRaw);
      const hasRawHeader = rest.includes(header);
      const hasEscapedHeader = !hasRawHeader && rest.includes(escapedHeader);
      const hasRawClose = !hasRawHeader && !hasEscapedHeader && rest.includes(closeMarkerRaw);
      const hasEscapedClose = !hasRawHeader && !hasEscapedHeader && !hasRawClose && rest.includes(escapedClose);
      if (!hasRawHeader && !hasEscapedHeader && !hasRawClose && !hasEscapedClose) continue;
      const escaped = hasEscapedHeader || hasEscapedClose;
      const prefix = escaped ? escapedHeader : header;
      const closeMarker = escaped ? escapedClose : closeMarkerRaw;
      const visibleBody = escaped ? escapedBlock.slice(prefix.length) : block.slice(header.length);
      const openToken = escaped ? '&lt;embed ' : '<embed ';
      const pIdx = rest.indexOf(prefix);
      if (pIdx >= 0) {
        const bodyStart = pIdx + prefix.length;
        const headLen = commonPrefixLen(rest.slice(bodyStart), visibleBody);
        const remainingBody = visibleBody.slice(headLen);
        const closeIdx = findMatchingCloseIndex(rest, bodyStart + headLen, closeMarker, openToken, remainingBody);
        const tailLen = closeIdx >= 0
          ? commonSuffixLen(rest.slice(bodyStart + headLen, closeIdx), remainingBody)
          : 0;
        if (headLen > 0 || tailLen > 0) {
          const headSlice = headLen > 0 ? rest.slice(bodyStart, bodyStart + headLen) : '';
          const tailSlice = tailLen > 0 ? rest.slice(closeIdx - tailLen, closeIdx) : '';
          if (tailLen > 0) {
            rest = rest.slice(0, closeIdx - tailLen) + rest.slice(closeIdx);
          }
          if (headLen > 0) {
            rest = rest.slice(0, bodyStart) + rest.slice(bodyStart + headLen);
          }
          embeds += headSlice + tailSlice;
        }
      } else {
        const closeIdx = rest.indexOf(closeMarker);
        if (closeIdx > 0) {
          const tailLen = commonSuffixLen(rest.slice(0, closeIdx), visibleBody);
          if (tailLen > 0 && (tailLen === visibleBody.length || tailLen >= 16 || rest.slice(0, closeIdx - tailLen).endsWith(']\n'))) {
            const tailSlice = rest.slice(closeIdx - tailLen, closeIdx);
            rest = rest.slice(0, closeIdx - tailLen) + rest.slice(closeIdx);
            embeds += tailSlice;
          }
        }
      }
    }
    if (inHandoff) handoff = handoff.replace(text, () => rest);
    else history = history.replace(text, () => rest);
  }
  return {
    system: measure(system.replace(memory, '')), memory: measure(memory),
    world: measure(world), handoff: measure(handoff), embed: measure(embeds), history: measureHistory(history, input.historyAndTools),
  };
}

function totalSizes(requests: TraceRequest[]): ContextSizes {
  const sizes = structuredClone(requests[0]!.sizes);
  for (const request of requests.slice(1)) {
    for (const k of contextSections) {
      sizes[k].chars += request.sizes[k].chars;
      sizes[k].estimatedTokens += request.sizes[k].estimatedTokens;
    }
  }
  return sizes;
}

/** Snapshot JSON data before the runner appends another tool result or rewrites the active view. */
function snapshot<T>(data: T): T {
  return JSON.parse(JSON.stringify(data));
}

export class TurnTrace {
  readonly requests: TraceRequest[] = [];
  readonly expansions = new Map<string, TraceEmbed>();
  /**
   * Content-addressed trace blobs are shared by successive API steps. Keep the
   * small amount of CAS metadata in memory for this turn so a repeated history
   * string does not get hashed, compressed, stat'ed, and utime-refreshed again.
   * The map stores string keys only. The string itself is already retained by
   * the model message history and is not cloned here.
   */
  private readonly contextBlobMemo = new Map<string, { sha256: string; bytes: number }>();
  private readonly contextBlobs = new Map<string, ContextBlob>();
  private readonly redactionMemo = new Map<string, string>();
  /** Tracks requests already serialized by prior `attach()` calls on multi-step
   * turns so subsequent steps only attach their own new requests (avoiding
   * O(N^2) cumulative inflation), while still allowing uncommitted failure
   * fallback re-attachment when no new request was started after a failed commit. */
  private attachedCount = 0;
  private lastAttachedStart = 0;
  systemPrompt: string | null = null;
  memories = emptyMemory();
  /** Prefix values kept for a CLI resume even though the delta prompt omits
   * them. They are metadata only and are excluded from request byte sizing. */
  inheritedSystemPrompt: string | null = null;
  inheritedMemories: TraceMemories | null = null;
  worldSnapshot: string | null = null;
  compactHandoff: string | null = null;
  readonly issueIds = new Set<string>();
  readonly hasAssignment: boolean;
  readonly actor: ActorRecord;
  readonly tracesDir: string;

  constructor(actor: ActorRecord, tracesDir: string, inbox: readonly InboxRecord[], issueId?: string | null) {
    this.actor = actor;
    this.hasAssignment = inbox.some(item => item.kind === 'delegate' || item.kind === 'goal');
    this.tracesDir = tracesDir;
    for (const id of [issueId, actor.issueId]) if (id) this.issueIds.add(id);
    for (const item of inbox) this.observeIssue(item);
  }

  handoff(text: string) {
    const start = text.indexOf('<compact-handoff>');
    const end = text.lastIndexOf('</compact-handoff>');
    this.compactHandoff = start < 0 ? text : text.slice(start, end < start ? undefined : end + '</compact-handoff>'.length);
  }

  observeIssue(item: InboxRecord) {
    const { issue, issueId, issueIds } = item.payload;
    for (const id of [issue, issueId, ...(Array.isArray(issueIds) ? issueIds : []), item.refId]) {
      if (typeof id === 'string' && /^I\d+$/.test(id)) this.issueIds.add(id);
    }
  }

  /** Include issues bound by messages emitted during the turn, not only issues
   * present on the incoming inbox batch. */
  observeOutbound(item: Pick<InboxPostInput, 'refId' | 'payload'>) {
    const payload = item.payload && typeof item.payload === 'object'
      ? item.payload as { issue?: unknown; issueId?: unknown; issueIds?: unknown }
      : {};
    for (const id of [payload.issue, payload.issueId, ...(Array.isArray(payload.issueIds) ? payload.issueIds : []), item.refId]) {
      if (typeof id === 'string' && /^I\d+$/.test(id)) this.issueIds.add(id);
    }
  }

  expansion(id: string, kind: string, original: string, result: ExpandEmbedsResult, senderId?: string) {
    if (result.stats.references.length === 0) return;
    this.expansions.set(id, { id, kind, senderId, original, expanded: result.text, stats: result.stats });
  }

  received(item: InboxRecord, text: string) {
    this.observeIssue(item);
    const embed = this.expansions.get(`inbox:${item.targetActorId}:${item.seq}`);
    if (embed) embed.received = text;
  }

  private start(input: Omit<RequestInputs, 'embeds' | 'compactHandoff' | 'worldSnapshot'>) {
    const messages = input.historyAndTools.messages;
    const contains = (text?: string | null) => !!text && messages.some(m => m.content.includes(text));
    const compactHandoff = contains(this.compactHandoff) ? this.compactHandoff : null;
    const worldSnapshot = contains(this.worldSnapshot) ? this.worldSnapshot : null;
    const embeds = [...this.expansions.values()].filter(item =>
      item.received ? contains(item.received) : (contains(item.expanded) || contains(neutralizeChannelEnvelopeTags(item.expanded))),
    );
    const context = { ...input, compactHandoff, worldSnapshot, embeds };
    const request: TraceRequest = {
      at: Date.now(), ...context, embeds: snapshot(embeds), steps: [],
      ...(input.mode === 'api' && input.historyAndTools.payload
        ? measureProviderContext(context) : { sizes: measureContext(context) }),
    };
    this.requests.push(request);
    return request;
  }

  api(req: ModelRequest, compact: boolean, payload?: Record<string, unknown>) {
    const { model, system, messages, tools, toolChoice, reasoningEffort, maxTokens, stream, background } = req;
    const request = this.start({
      mode: 'api', kind: compact ? 'compact' : 'main', model, systemPrompt: system,
      memories: !payload && this.memories.block && !system.includes(this.memories.block) ? emptyMemory() : this.memories,
      // Freeze the request before tool execution appends the next result to
      // the shared model history. The trace writer reuses this snapshot and
      // performs the redacting copy at attach time without another clone.
      historyAndTools: snapshot({
        messages, tools: Array.isArray(payload?.tools) ? payload.tools : tools,
        options: { toolChoice, reasoningEffort, maxTokens, stream, background },
        ...(payload ? { payload } : {}),
      }),
    });
    return request;
  }

  apiEvent(request: TraceRequest, event: StreamEvent) {
    if (event.type === 'text_delta') request.response = (request.response ?? '') + event.text;
    if (event.type === 'thinking_delta') {
      const last = request.steps.at(-1);
      if (last?.kind === 'thinking') last.text += event.text;
      else request.steps.push({ kind: 'thinking', ts: Date.now(), text: event.text });
    }
  }

  apiResult(request: TraceRequest, result: ModelResponse) {
    if (result.text || !request.response) request.response = result.text;
    if (result.thinking) {
      const thinking = request.steps.find(step => step.kind === 'thinking');
      if (thinking) thinking.text = result.thinking;
      else request.steps.push({ kind: 'thinking', text: result.thinking });
    }
    for (const call of result.toolCalls) {
      request.steps.push({ kind: 'tool', toolName: call.tool, callId: call.callId, input: call.args });
    }
  }

  cli(
    prompt: string,
    model: string,
    kind: TraceRequest['kind'],
    options?: Record<string, unknown>,
    harnessRecords?: readonly RawRecord[],
    harnessSessionId?: string | null,
  ): TraceRequest {
    const anchorSystemPrompt = this.systemPrompt ?? this.inheritedSystemPrompt;
    const sentSystemPrompt = anchorSystemPrompt && prompt.includes(anchorSystemPrompt) ? anchorSystemPrompt : null;
    const inheritedSystemPrompt = kind === 'resume' && anchorSystemPrompt && !sentSystemPrompt
      ? anchorSystemPrompt
      : null;
    const anchorMemories = this.memories.block ? this.memories : (this.inheritedMemories ?? emptyMemory());
    const sentMemories = sentSystemPrompt ? anchorMemories : emptyMemory();
    const inheritedMemories = kind === 'resume' && inheritedSystemPrompt && anchorMemories.block
      ? snapshot(anchorMemories)
      : undefined;
    const request = this.start({
      mode: 'cli', model, kind, systemPrompt: sentSystemPrompt,
      ...(inheritedSystemPrompt ? { inheritedSystemPrompt, inheritedMemories } : {}),
      memories: sentMemories,
      historyAndTools: { messages: [{ role: 'user', content: prompt }], options },
    });
    if (harnessRecords) this.harnessSnapshot(harnessRecords, harnessSessionId);
    return request;
  }

  /** Attach the retained native harness transcript to the active CLI request.
   * The snapshot is taken at dispatch and then amended as new raw records
   * arrive, preserving a cutoff the viewer can audit. */
  harnessSnapshot(records: readonly RawRecord[], sessionId?: string | null): void {
    const request = this.requests.at(-1);
    if (!request || request.mode !== 'cli') return;
    const copied = snapshot(records);
    const seqs = copied.map((record) => record?.seq).filter((seq): seq is number => typeof seq === 'number');
    const firstSeq = seqs[0];
    const snapshotValue: TraceHarnessSnapshot = {
      sessionId: typeof sessionId === 'string' && sessionId.trim() ? sessionId : null,
      cutoff: Date.now(),
      complete: (firstSeq === undefined || firstSeq <= 1) && seqs.every((seq, index) => index === 0 || seq === seqs[index - 1]! + 1),
      records: copied,
    };
    request.harness = snapshotValue;
  }

  /** Add one raw record after dispatch without retaining mutable driver data. */
  harnessRecord(record: RawRecord): void {
    const request = this.requests.at(-1);
    if (!request || request.mode !== 'cli') return;
    const current = request.harness;
    if (!current) {
      request.harness = {
        sessionId: null,
        cutoff: Date.now(),
        complete: false,
        records: [snapshot(record)],
      };
      return;
    }
    if (current.records.some((item) => (item as { seq?: unknown })?.seq === record.seq)) return;
    const records = [...current.records, snapshot(record)];
    const seqs = records.map((item) => (item as { seq?: unknown })?.seq)
      .filter((seq): seq is number => typeof seq === 'number');
    request.harness = {
      ...current,
      cutoff: Date.now(),
      complete: seqs.every((seq, index) => index === 0 || seq === seqs[index - 1]! + 1) &&
        (seqs[0] === undefined || seqs[0] <= 1),
      records,
    };
  }

  cliEvent(event: RuntimeEventBody, ts: number) {
    const request = this.requests.at(-1);
    if (!request) return;
    if (event.type === 'thinking_delta' && event.text) {
      const last = request.steps.at(-1);
      if (last?.kind === 'thinking') last.text += event.text;
      else this.step({ kind: 'thinking', ts, text: event.text });
    } else if (event.type === 'text_delta' && !event.provisional && request.mode === 'cli') {
      // API-backed Pi already records the response from the upstream stream.
      request.response = (request.response ?? '') + event.text;
    } else if (event.type === 'tool_started') {
      this.step({ kind: 'tool', ts, callId: event.callId, toolName: event.toolName, input: event.input });
    } else if (event.type === 'tool_updated') {
      this.step({ kind: 'tool', callId: event.callId, input: event.input });
    } else if (event.type === 'tool_ended') {
      this.step({
        kind: 'tool', callId: event.callId, endTs: ts, toolName: event.toolName, output: event.output,
        exitCode: event.output?.exitCode, status: event.output?.isError ? 'error' : 'done',
      });
    }
  }

  step(step: TraceStep) {
    const request = this.requests.at(-1);
    if (!request) return;
    const prior = step.callId && request.steps.findLast(s => s.kind === 'tool' && s.callId === step.callId);
    if (prior) Object.assign(prior, Object.fromEntries(Object.entries(step).filter(([, v]) => v !== undefined)));
    else request.steps.push(step);
  }

  async attach(message: BoundaryMessageInput) {
    if (!this.requests.length) return;
    if (this.attachedCount > this.requests.length) {
      this.attachedCount = 0;
      this.lastAttachedStart = 0;
    }
    const batch = this.requests.length > this.attachedCount
      ? (() => {
          const start = this.attachedCount;
          this.lastAttachedStart = start;
          this.attachedCount = this.requests.length;
          return this.requests.slice(start);
        })()
      : this.requests.slice(this.lastAttachedStart);
    if (!batch.length) return;
    const last = batch.at(-1)!;
    try {
      const headline = previewText(message.summary, previewText(last.response, `${this.actor.name} 的一次模型请求`));
      // Keep an absent trigger absent. The headline is the assistant's own
      // summary and must not be printed again as if it were user input.
      const trigger = triggerPreview(batch);
      const summary: TraceSummary = {
        mode: last.mode, model: last.model, requestCount: batch.length,
        hasHandoff: this.hasAssignment || batch.some(r => !!r.compactHandoff),
        issueIds: [...this.issueIds], actorName: this.actor.name, parentId: this.actor.parentId,
        requestKinds: [...new Set(batch.map(r => `${r.mode}·${r.kind}`))],
        headline, ...(trigger ? { triggerPreview: trigger } : {}),
      };
      const { sha256, blobs } = await writeContext(
        this.tracesDir,
        { version: 1, requests: batch },
        this.contextBlobMemo,
        this.contextBlobs,
        this.redactionMemo,
      );
      message.contextBlobs = blobs;
      message.meta = {
        ...message.meta, contextManifestCasSha256: sha256, contextSizes: totalSizes(batch), contextSummary: summary,
      };
    } catch {
      // A disk failure must not turn an already executed model/tool call into a retry.
      message.meta = { ...message.meta, contextCaptureFailed: true };
    }
  }
}

// Separate identical text even where a CLI/provider has concatenated several
// sections. Never interpret keys or objects supplied by a tool as references.
async function writeContext(
  tracesDir: string,
  manifest: TurnContextManifest,
  textMemo: Map<string, { sha256: string; bytes: number }> = new Map(),
  blobMemo: Map<string, ContextBlob> = new Map(),
  redactionMemo: Map<string, string> = new Map(),
) {
  // redactSecretValue is a non-mutating structural transform. Calling
  // snapshot() before it used to clone every history message a second time on
  // every step, before the redactor cloned it again. Avoid that redundant full
  // deep copy while retaining the exact redaction and JSON shape.
  // Keep each request's redaction walk independent. The redactor uses a
  // WeakSet to detect cycles, and sharing that set across requests would mark
  // intentionally reused message objects as circular references.
  const safe: TurnContextManifest = {
    version: manifest.version,
    requests: manifest.requests.map(request => redactSecretValue(request, 0, new WeakSet(), redactionMemo)),
  };
  const strings = new Map<string, Buffer>();
  const referenced = new Set<string>();
  const add = (text: string, memoize = true) => {
    const memo = memoize ? textMemo.get(text) : undefined;
    const sha = memo?.sha256 ?? createHash('sha256').update(text).digest('hex');
    referenced.add(sha);
    if (memoize && !memo) textMemo.set(text, { sha256: sha, bytes: Buffer.byteLength(text) });
    // A previous attach may have memoized the digest before a disk write
    // failed. Retry such a blob until its successful CAS metadata is present.
    if ((!memo || !blobMemo.has(sha)) && !strings.has(sha)) strings.set(sha, Buffer.from(text));
    return sha;
  };
  const anchors = [...new Set(safe.requests.flatMap(r =>
    [r.systemPrompt, r.worldSnapshot, r.compactHandoff].filter((s): s is string => !!s),
  ))].sort((a, b) => b.length - a.length);
  const pieces = (text: string): string[] => {
    if (text.length > 4_000_000) {
      let cut = 4_000_000;
      if (/[\uD800-\uDBFF]/.test(text[cut - 1]!)) cut--;
      return [add(text.slice(0, cut)), ...pieces(text.slice(cut))];
    }
    return [add(text)];
  };
  const packed = JSON.stringify(safe, (key, value) => {
    if (typeof value !== 'string' || !value || !value.isWellFormed()) return value;
    if (value.length < 512 && !value.startsWith(TRACE_TEXT_REF) && !anchors.includes(value) &&
        key !== 'content' && key !== 'text' && key !== 'block') return value;
    // Native images are also present as strings in the parsed payload.
    // Give their wire representation the same CAS keys across tools and
    // retries, without reserializing any part of the provider request.
    let parts = [value];
    if (key === 'wireRequest') {
      let start = 0;
      parts = [];
      for (const match of value.matchAll(/"((?:data:image\/[\w.+-]+;base64,)?[a-zA-Z0-9+/]{512,}={0,2})"/g)) {
        parts.push(value.slice(start, match.index + 1), match[1]!);
        start = match.index + match[0].length - 1;
      }
      parts.push(value.slice(start));
    }
    for (const anchor of anchors) {
      if (value === anchor) break;
      if (!value.includes(anchor)) continue;
      parts = parts.flatMap(part => {
        if (anchors.includes(part)) return [part];
        const at = part.indexOf(anchor);
        return at < 0 ? [part] : [part.slice(0, at), anchor, part.slice(at + anchor.length)].filter(Boolean);
      });
    }
    return TRACE_TEXT_REF + parts.flatMap(pieces).join('.');
  });
  // A manifest changes on every step. Do not retain its full JSON as a memo
  // key, while still memoizing reusable history/tool text above.
  const sha256 = add(packed, false);
  const entries = [...strings.entries()];
  for (let i = 0; i < entries.length; i += 8) {
    await Promise.all(entries.slice(i, i + 8).map(async ([sha, bytes]) => {
      const written = await writeTraceBlobAtomicAsync(tracesDir, bytes, Date.now(), sha);
      const blob = { sha256: written.sha256, bytes: written.bytes, compressedBytes: written.compressedBytes };
      blobMemo.set(sha, blob);
    }));
  }
  // The manifest itself is always new when the request/response changes. Add
  // it after the externalized text so the CAS list is complete and ordered as
  // before. Repeated text blobs resolve from memo without touching the disk.
  const manifestBlob = blobMemo.get(sha256) ?? await (async () => {
    const written = await writeTraceBlobAtomicAsync(tracesDir, Buffer.from(packed), Date.now(), sha256);
    const blob = { sha256: written.sha256, bytes: written.bytes, compressedBytes: written.compressedBytes };
    blobMemo.set(sha256, blob);
    return blob;
  })();
  const blobs: ContextBlob[] = [];
  for (const sha of referenced) {
    const blob = blobMemo.get(sha);
    if (blob) blobs.push(blob);
  }
  // `add(packed)` is the final insertion into `referenced`, matching the
  // historical text-blobs-then-manifest order. Keep that stable for callers
  // that display or instrument the emitted list.
  if (!blobs.some(blob => blob.sha256 === manifestBlob.sha256)) blobs.push(manifestBlob);
  return { sha256, blobs };
}

// One observer per Leaf turn. Nothing here supplies inputs to the model.
import { createHash } from 'node:crypto';
import type { RuntimeEventBody } from '../../harness/src/index.ts';
import { writeTraceBlobAtomicAsync, type BoundaryMessageInput } from '../../kernel/src/index.ts';
import { neutralizeChannelEnvelopeTags, redactSecretValue } from '../../platform/src/index.ts';
import {
  contextSections, escapeXmlAttr, TRACE_TEXT_REF, type ActorRecord, type ContextBlob, type ContextSizes,
  type ExpandEmbedsResult, type InboxRecord, type TraceEmbed, type TraceMemories,
  type TraceRequest, type TraceStep, type TraceSummary, type TurnContextManifest,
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
          .replace(/<world>[\s\S]*?<\/world>/g, '')
          .replace(/<sys\b[^>]*\bkind="compact_hint"[^>]*>[\s\S]*?<\/sys>/gi, '')
          .replace(/<harness-compact-hint\b[^>]*>[\s\S]*?<\/harness-compact-hint>/gi, '');
        const preview = previewText(content);
        if (preview) return preview;
      }
    }
  }
  return '';
}

// Count the injected text once. An expanded handoff can itself contain
// references, and a CLI dispatch includes the system block in the user input.
function measureContext(input: RequestInputs): ContextSizes {
  const { messages, tools } = input.historyAndTools;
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
    const text = item.received ?? item.expanded;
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
      const escaped = !rest.includes(block);
      const visible = escaped ? neutralizeChannelEnvelopeTags(block) : block;
      if (!rest.includes(visible)) continue;
      const header = item.expanded.slice(open, start);
      const prefix = escaped ? neutralizeChannelEnvelopeTags(header) : header;
      rest = rest.replace(visible, () => prefix);
      embeds += visible.slice(prefix.length);
    }
    if (inHandoff) handoff = handoff.replace(text, () => rest);
    else history = history.replace(text, () => rest);
  }
  if (tools?.length) history += JSON.stringify(tools);
  for (const { role: _role, content: _content, ...rest } of messages) {
    if (Object.keys(rest).length) history += JSON.stringify(rest);
  }
  return {
    system: measure(system.replace(memory, '')), memory: measure(memory),
    world: measure(world), handoff: measure(handoff), embed: measure(embeds), history: measure(history),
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
    const embeds = [...this.expansions.values()].filter(item => contains(item.received ?? item.expanded));
    const request: TraceRequest = {
      at: Date.now(), ...input, compactHandoff, worldSnapshot, embeds: snapshot(embeds), steps: [],
      sizes: measureContext({ ...input, compactHandoff, worldSnapshot, embeds }),
    };
    this.requests.push(request);
    return request;
  }

  api(req: ModelRequest, compact: boolean) {
    const { model, system, messages, tools, toolChoice, reasoningEffort, maxTokens, stream, background } = req;
    const request = this.start({
      mode: 'api', kind: compact ? 'compact' : 'main', model, systemPrompt: system,
      memories: this.memories.block && system.includes(this.memories.block) ? this.memories :
        this.memories.block ? emptyMemory() : this.memories,
      historyAndTools: snapshot({ messages, tools, options: { toolChoice, reasoningEffort, maxTokens, stream, background } }),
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

  cli(prompt: string, model: string, kind: TraceRequest['kind'], options?: Record<string, unknown>): TraceRequest {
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
    return this.start({
      mode: 'cli', model, kind, systemPrompt: sentSystemPrompt,
      ...(inheritedSystemPrompt ? { inheritedSystemPrompt, inheritedMemories } : {}),
      memories: sentMemories,
      historyAndTools: { messages: [{ role: 'user', content: prompt }], options },
    });
  }

  cliEvent(event: RuntimeEventBody, ts: number) {
    const request = this.requests.at(-1);
    if (!request) return;
    if (event.type === 'thinking_delta' && event.text) {
      const last = request.steps.at(-1);
      if (last?.kind === 'thinking') last.text += event.text;
      else this.step({ kind: 'thinking', ts, text: event.text });
    } else if (event.type === 'text_delta' && !event.provisional) {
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
    const last = this.requests.at(-1)!;
    try {
      const headline = previewText(message.summary, previewText(last.response, `${this.actor.name} 的一次模型请求`));
      const trigger = triggerPreview(this.requests) || headline;
      const summary: TraceSummary = {
        mode: last.mode, model: last.model, requestCount: this.requests.length,
        hasHandoff: this.hasAssignment || this.requests.some(r => !!r.compactHandoff),
        issueIds: [...this.issueIds], actorName: this.actor.name, parentId: this.actor.parentId,
        requestKinds: [...new Set(this.requests.map(r => `${r.mode}·${r.kind}`))],
        headline, triggerPreview: trigger,
      };
      const { sha256, blobs } = await writeContext(this.tracesDir, { version: 1, requests: this.requests });
      message.contextBlobs = blobs;
      message.meta = {
        ...message.meta, contextManifestCasSha256: sha256, contextSizes: totalSizes(this.requests), contextSummary: summary,
      };
    } catch {
      // A disk failure must not turn an already executed model/tool call into a retry.
      message.meta = { ...message.meta, contextCaptureFailed: true };
    }
  }
}

// Separate identical text even where a CLI/provider has concatenated several
// sections. Never interpret keys or objects supplied by a tool as references.
async function writeContext(tracesDir: string, manifest: TurnContextManifest) {
  const safe = redactSecretValue(snapshot(manifest));
  const strings = new Map<string, Buffer>();
  const add = (text: string) => {
    const sha = createHash('sha256').update(text).digest('hex');
    if (!strings.has(sha)) strings.set(sha, Buffer.from(text));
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
    let parts = [value];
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
  const sha256 = add(packed);
  const entries = [...strings.values()];
  const blobs: ContextBlob[] = [];
  for (let i = 0; i < entries.length; i += 8) {
    const batch = await Promise.all(entries.slice(i, i + 8).map(bytes => writeTraceBlobAtomicAsync(tracesDir, bytes)));
    for (const { sha256, bytes, compressedBytes } of batch) blobs.push({ sha256, bytes, compressedBytes });
  }
  return { sha256, blobs };
}

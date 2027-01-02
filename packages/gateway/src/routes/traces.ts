import path from 'node:path';
import { traceFlowScript, traceFlowStyles } from './traces-flow.ts';
import type { RouteRequest } from './context.ts';
import { admitAuth, assertOriginCsrfHeaders, readJsonBody } from './context.ts';
import { sendError, sendJson } from '../auth.ts';
import {
  DEFAULT_TRACE_TURN_LIMIT,
  MAX_TRACE_TURN_LIMIT,
  listTraceAnnotations,
  listTraceTurns,
  listTraceTurnsPage,
  readTraceTurn,
  type TraceNativeSessionInfo,
  traceOverview,
  TraceUnavailableError,
  type TraceAnnotation,
  type TraceAnnotationInput,
  type TraceMemories,
  type TraceOverview,
  type TraceTurn,
  type TraceTurnHeader,
} from '../../../store/src/index.ts';
import {
  localAgySlotId, nativeTranscriptReader, redactSecretValue, sanitizePersistentHomeSegment, type NativeTranscriptReader,
} from '../../../platform/src/index.ts';

const DEFAULT_ACTOR_FULL_LIMIT = 20;
const MAX_ACTOR_FULL_LIMIT = 50;
const DEFAULT_EXPORT_LIMIT = 50;
const MAX_EXPORT_LIMIT = 200;
const MAX_CAS_CONCURRENCY = 4;

function json(value: unknown): string { return JSON.stringify(value); }
function escapeInlineJson(serialized: string): string { return serialized.replace(/</g, '\\u003c'); }

function parseBoundedLimit(raw: string | null, fallback: number, max: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(max, Math.trunc(n)));
}

function parseBoolParam(raw: string | null): boolean {
  return raw === '1' || raw === 'true';
}

function normalizeTurnQueryParam(raw: string | null): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.replace(/^(?:turn:){2,}/, 'turn:');
  return normalized.startsWith('live:') ? undefined : normalized;
}

function setTraceSecurityHeaders(res: { setHeader(name: string, value: string): unknown }): void {
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function inExportScope(annotation: TraceAnnotation, issueId?: string): boolean {
  return !issueId || !annotation.issue_id || annotation.issue_id === issueId;
}

// Live selectors include the workspace directory. Offline exports must use
// only their own turns, including when one turn was bound to several issues.
function exportHeaders(ctx: RouteRequest['ctx'], turns: TraceTurnHeader[], issueId?: string): TraceTurnHeader[] {
  const actors = new Set(turns.map(turn => turn.actorId));
  const issues = new Set(issueId ? [issueId] : turns.flatMap(turn => turn.issueIds));
  const parentInScope = (id: string | null) => id && actors.has(id) ? id : null;
  return turns.map(turn => ({
    ...turn,
    parentId: parentInScope(turn.parentId),
    issueIds: issueId ? [issueId] : turn.issueIds,
    annotationCount: issueId && turn.issueIds.length > 1 && turn.annotationCount
      ? listTraceAnnotations(ctx.store.db, { messageId: turn.messageId }).filter(a => inExportScope(a, issueId)).length
      : turn.annotationCount,
    delegatedActors: turn.delegatedActors.filter(actor => actors.has(actor.id)).map(actor => ({
      ...actor,
      parentId: parentInScope(actor.parentId),
      issueIds: actor.issueIds.filter(id => issues.has(id)),
    })),
  }));
}

function scrubPublishedText(text: string): string {
  // CLI prompts, SDK payloads and history can repeat the same private blocks.
  // Fold even truncated previews, but keep literal tag names in the prompt guide.
  // `memory-delta` is a real mid-session pin update and must be treated like the
  // initial memory block everywhere a request body is repeated.
  let scrubbed = text
    // Native image data can occur in a JSON wireRequest or as a data URI in
    // provider payload text. Scrub the bytes before path matching so a `/` in
    // base64 cannot be mistaken for a local path. The context check keeps
    // ordinary JSON `data` fields readable while covering both key orders in
    // Anthropic, OpenAI and Gemini image objects.
    .replace(/(data:image\/[\w.+-]+;base64,)[A-Za-z0-9+/=_-]+/gi, '$1[image-bytes-redacted]')
    .replace(/("data"\s*:\s*")([A-Za-z0-9+/=_-]+)(")/gi, (whole, prefix, bytes, suffix, offset, source) => {
      const at = Number(offset);
      const context = String(source).slice(Math.max(0, at - 320), Math.min(String(source).length, at + whole.length + 320));
      return /"(?:type|mime_type|mimeType)"\s*:\s*"(?:base64|[^\"]*image\/)/i.test(context)
        ? `${prefix}[image-bytes-redacted]${suffix}`
        : whole;
    })
    .replace(/\x60<(memory(?:-delta)?|user-profile|world(?:-delta)?)>\x60/gi, '[$1]')
    .replace(/(?:<|&lt;)(memory(?:-delta)?|user-profile|world(?:-delta)?)(?:\s[^<>]*?)?(?<!\/)(?:>|&gt;)[\s\S]*?(?:(?:<|&lt;)\/\1\s*(?:>|&gt;)|$)/gi, '[$1]')
    // Keep MIME strings such as image/png intact. The old path regexp started
    // at the slash inside that string and changed it to `[path]`.
    .replace(/\b(?:ssh|https?|wss?):\/\/[^\s"'<>]+/gi, '[host]')
    // Match both email and scp-style user@host:path, including single-label hosts.
    .replace(/(?<![\w.%+-])[\w.%+-]+@(?:[\w.-]+|\[[\da-f:]+\])(?::[^\s"'<>]+)?/gi, '[address]')
    .replace(/(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)(?::\d+)?/g, '[ip]')
    // Keep MIME and URL schemes intact. Windows paths are handled separately
    // because their first slash is preceded by the drive-colon.
    .replace(/\b[A-Za-z]:[\\/][^\s"']+/g, '[path]')
    .replace(/(?<![\w.:-])\/[^\s"']+/g, '[path]');
  return scrubbed;
}

function scrubCrossIssueText(text: string, issueId: string): string {
  // Inbox channel envelopes carry their issue binding in the opening tag. A
  // multi-issue turn can therefore be exported without shipping a sibling
  // issue's body, while preserving the target issue's envelope unchanged.
  const channel = /<(ch:(?:owner|parent|worker|external)|fyi|entry|sys)\b([^>]*)>[\s\S]*?<\/\1>|<(ch:(?:owner|parent|worker|external)|fyi|entry|sys)\b([^>]*)\/>/gi;
  return text.replace(channel, (whole, _name, attrs = '', selfName, selfAttrs = '') => {
    const rawAttrs = String(attrs || selfAttrs || '');
    const issues = [...rawAttrs.matchAll(/\bissue\s*=\s*["']([^"']+)["']/gi)]
      .flatMap(match => String(match[1]).split(/[,\s]+/))
      .filter(Boolean);
    if (issues.length > 0 && issues.some(id => id !== issueId)) return '[cross-issue-redacted]';
    return whole;
  });
}

function objectHasCrossIssueBinding(value: Record<string, unknown>, issueId: string): boolean {
  for (const [key, child] of Object.entries(value)) {
    if (!/^issue(?:Id|Ids)?$/i.test(key)) continue;
    const ids = Array.isArray(child) ? child : [child];
    if (ids.some(id => typeof id === 'string' && id.trim() && id.trim() !== issueId)) return true;
  }
  return false;
}

function scopeTraceValue(value: unknown, issueId: string, key = ''): unknown {
  if (typeof value === 'string') return scrubCrossIssueText(value, issueId);
  if (Array.isArray(value)) return value.map(item => scopeTraceValue(item, issueId, key));
  if (!value || typeof value !== 'object') return value;
  if (/^(?:payload|input|output|arguments|content|body)$/i.test(key) && objectHasCrossIssueBinding(value as Record<string, unknown>, issueId)) {
    return '[cross-issue-redacted]';
  }
  const out: Record<string, unknown> = {};
  for (const [childKey, child] of Object.entries(value)) out[childKey] = scopeTraceValue(child, issueId, childKey);
  return out;
}

function scopeTraceTurn(turn: TraceTurn, issueId?: string): TraceTurn {
  if (!issueId) return turn;
  const scoped = scopeTraceValue(turn, issueId) as TraceTurn;
  const originalRequests = turn.manifest?.requests ?? [];
  const scopedRequests = scoped.manifest?.requests ?? [];
  for (let requestIndex = 0; requestIndex < originalRequests.length; requestIndex += 1) {
    const original = originalRequests[requestIndex];
    const next = scopedRequests[requestIndex];
    if (!original || !next) continue;

    // TraceEmbed has no issue field of its own. Its `received` envelope is the
    // durable binding, so use it to keep a sibling issue's expanded body from
    // surviving as an apparently unscoped `embeds.expanded` value.
    for (let embedIndex = 0; embedIndex < original.embeds.length; embedIndex += 1) {
      const embed = original.embeds[embedIndex];
      const nextEmbed = next.embeds[embedIndex];
      if (!embed || !nextEmbed) continue;
      const cross = [embed.received, embed.original, embed.expanded]
        .filter((text): text is string => typeof text === 'string')
        .some(text => scrubCrossIssueText(text, issueId).includes('[cross-issue-redacted]'));
      if (!cross) continue;
      nextEmbed.original = '[cross-issue-redacted]';
      nextEmbed.expanded = '[cross-issue-redacted]';
      if ('received' in nextEmbed) nextEmbed.received = '[cross-issue-redacted]';
    }

    // Tool results do not carry an issue column. Follow the message stream
    // until a sibling envelope appears and redact only tool messages/results
    // that follow that envelope. This prevents a mixed-issue turn from
    // attributing the sibling's output to the selected issue.
    const crossCalls = new Set<string>();
    let siblingEnvelope = false;
    const originalMessages = original.historyAndTools.messages ?? [];
    const scopedMessages = next.historyAndTools.messages ?? [];
    for (let messageIndex = 0; messageIndex < originalMessages.length; messageIndex += 1) {
      const message = originalMessages[messageIndex];
      if (!message) continue;
      if (message.role === 'user' && typeof message.content === 'string') {
        const scrubbed = scrubCrossIssueText(message.content, issueId);
        siblingEnvelope = scrubbed.includes('[cross-issue-redacted]');
      }
      if (message.role !== 'tool' || !siblingEnvelope) continue;
      if (message.toolCallId) crossCalls.add(message.toolCallId);
      const nextMessage = scopedMessages[messageIndex];
      if (nextMessage) nextMessage.content = '[cross-issue-redacted]';
    }
    for (const step of next.steps) {
      if (step.kind === 'tool' && step.callId && crossCalls.has(step.callId)) {
        step.input = '[cross-issue-redacted]';
        step.output = '[cross-issue-redacted]';
      }
    }
    // Older manifests may omit role=tool history while still recording the
    // tool step. With no call ID to correlate, fail closed for this mixed
    // request instead of exporting an unbound sibling result.
    if (crossCalls.size === 0 && siblingEnvelope) {
      for (const step of next.steps) {
        if (step.kind === 'tool') {
          step.input = '[cross-issue-redacted]';
          step.output = '[cross-issue-redacted]';
        }
      }
    }
  }
  return scoped;
}

// Keep only the fields used to explain inclusion, exclusion and size. Topics,
// sources and pre-truncation originals can be as sensitive as the rendered block.
function publishedMemories(value: TraceMemories) {
  return {
    block: value.block == null ? null : '[memory]',
    included: Array.isArray(value.included) ? value.included.map(pin => ({ id: pin?.id, chars: pin?.chars })) : [],
    excluded: Array.isArray(value.excluded) ? value.excluded.map(pin => ({ id: pin?.id, reason: pin?.reason })) : [],
  };
}

function redactTracePayload<T>(value: T, stringMemo?: Map<string, string>): T {
  return redactSecretValue(value, 0, new WeakSet(), stringMemo);
}

function scrubPublished(value: TraceOverview | TraceTurn, stringMemo?: Map<string, string>): unknown {
  const redacted = redactTracePayload(value, stringMemo);
  // Remove exact copies first. A pin can quote closing tags, and inherited
  // prompts may embed an entire block without any markup.
  const blocks = new Map<string, string>();
  if ('manifest' in redacted) {
    for (const req of redacted.manifest.requests) {
      for (const block of [req.memories?.block, req.inheritedMemories?.block]) {
        if (block) blocks.set(block, '[memory]');
      }
      if (req.worldSnapshot) blocks.set(req.worldSnapshot, '[world]');
    }
  }
  const scrub = (entry: unknown, key = ''): unknown => {
    if (Array.isArray(entry)) return entry.map((item) => scrub(item, key));
    if (entry && typeof entry === 'object') {
      const out: Record<string, unknown> = {};
      for (const [childKey, child] of Object.entries(entry)) {
        if (/^(harness|hostname|host|pid|ppid|process(?:Id|Path)|cwd|workDir)$/i.test(childKey)) continue;
        if (/^(?:inherited)?memories$/i.test(childKey) && child != null) {
          out[childKey] = scrub(publishedMemories(child as TraceMemories));
        } else if (/^(?:source|inlineData|inline_data)$/i.test(childKey) && child && typeof child === 'object' && !Array.isArray(child)) {
          const image = { ...(child as Record<string, unknown>) };
          const type = String(image.type ?? image.mimeType ?? image.mime_type ?? '');
          if (/base64|^image\//i.test(type) && typeof image.data === 'string') {
            image.data = '[image-bytes-redacted]';
          }
          out[childKey] = scrub(image, childKey);
        } else if (/^(?:url|image_url)$/i.test(childKey) && typeof child === 'string' && /^data:image\//i.test(child)) {
          out[childKey] = child.replace(/^(data:image\/[\w.+-]+;base64,)[A-Za-z0-9+/=]+$/i, '$1[image-bytes-redacted]');
        } else {
          out[scrubPublishedText(childKey)] = scrub(child, childKey);
        }
      }
      return out;
    }
    if (typeof entry !== 'string') return entry;
    if (/path|dir|file|cwd|work/i.test(key)) return '[path]';
    let text = entry;
    for (const [block, replacement] of blocks) {
      if (text.length >= block.length) text = text.replaceAll(block, replacement);
    }
    return scrubPublishedText(text);
  };
  return scrub(redacted);
}

function publishedTurn(turn: TraceTurn, stringMemo?: Map<string, string>): TraceTurn {
  return scrubPublished(turn, stringMemo) as TraceTurn;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
  shouldStop?: () => boolean,
): Promise<Array<R | undefined>> {
  if (items.length === 0) return [];
  const results = new Array<R | undefined>(items.length);
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  const worker = async () => {
    while (true) {
      if (shouldStop?.()) return;
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export interface ExportWritableStream {
  statusCode?: number;
  setHeader?(name: string, value: string): unknown;
  write(chunk: string): boolean;
  end(chunk?: string): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
  readonly destroyed?: boolean;
  readonly writableEnded?: boolean;
  readonly writableFinished?: boolean;
  readonly closed?: boolean;
}

function detachStreamListener(
  stream: ExportWritableStream,
  event: string,
  listener: (...args: any[]) => void,
): void {
  if (typeof stream.off === 'function') stream.off(event, listener);
  else stream.removeListener?.(event, listener);
}

export interface StreamWriteController {
  readonly aborted: boolean;
  write(chunk: string): Promise<boolean>;
  end(tail?: string): Promise<void>;
  dispose(): void;
}

export function createStreamWriteController(res: ExportWritableStream): StreamWriteController {
  let aborted = Boolean(res.destroyed || res.writableEnded || res.closed);
  let ending = false;
  let wakeWaiter: (() => void) | null = null;

  const isAborted = (): boolean => {
    if (aborted) return true;
    if (res.destroyed || (!ending && (res.writableEnded || (res.closed && !res.writableFinished)))) {
      aborted = true;
      return true;
    }
    return false;
  };

  const onClose = (): void => {
    if (!ending && !res.writableFinished) {
      aborted = true;
      wakeWaiter?.();
    }
  };

  const onError = (): void => {
    aborted = true;
    wakeWaiter?.();
  };

  res.on('close', onClose);
  res.on('error', onError);

  const write = async (chunk: string): Promise<boolean> => {
    if (!chunk) return !isAborted();
    if (isAborted()) return false;

    let syncDrained = false;
    let resolveDrain: (() => void) | null = null;
    const onDrain = (): void => {
      if (resolveDrain) {
        resolveDrain();
      } else {
        syncDrained = true;
      }
    };

    res.once('drain', onDrain);
    let ok: boolean;
    try {
      ok = res.write(chunk);
    } catch {
      detachStreamListener(res, 'drain', onDrain);
      aborted = true;
      return false;
    }
    if (ok) {
      detachStreamListener(res, 'drain', onDrain);
      return !isAborted();
    }
    if (syncDrained) {
      return !isAborted();
    }
    if (isAborted()) {
      detachStreamListener(res, 'drain', onDrain);
      return false;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        wakeWaiter = null;
        resolveDrain = null;
        detachStreamListener(res, 'drain', onDrain);
        resolve();
      };
      resolveDrain = done;
      wakeWaiter = done;
      if (syncDrained || isAborted()) {
        done();
      }
    });
    return !isAborted();
  };

  const end = async (tail?: string): Promise<void> => {
    if (isAborted()) return;
    if (tail) {
      const ok = await write(tail);
      if (!ok || isAborted()) return;
    }
    ending = true;
    if (!res.destroyed && !res.writableEnded) {
      try {
        res.end();
      } catch {
        aborted = true;
      }
    }
  };

  const dispose = (): void => {
    detachStreamListener(res, 'close', onClose);
    detachStreamListener(res, 'error', onError);
    wakeWaiter?.();
  };

  return {
    get aborted() {
      return isAborted();
    },
    write,
    end,
    dispose,
  };
}

async function readTraceTurnOrUnavailable(
  ctx: RouteRequest['ctx'],
  header: TraceTurnHeader,
  issueId: string | undefined,
  history: 'none' | 'refs' | ReadonlySet<string>,
  published = false,
): Promise<TraceTurn> {
  try {
    return await readTraceTurn(ctx.store.db, ctx.store.tracesDir, header, { issueId, history, published });
  } catch (err) {
    if (err instanceof TraceUnavailableError) {
      return {
        ...header,
        manifest: { version: 1, requests: [] },
        annotations: listTraceAnnotations(ctx.store.db, { messageId: header.messageId }),
      };
    }
    throw err;
  }
}

// Resolve exactly the selected provider's own profile, never search other
// actors or open a path from a transcript. Do this lazily on detail reads only.
function retainedNativeReader(
  ctx: RouteRequest['ctx'], header: TraceTurnHeader, info: TraceNativeSessionInfo,
): NativeTranscriptReader | undefined {
  const provider = info.provider.replace(/^oar-/, '').replace(/^antigravity$/, 'agy');
  if (!['agy', 'codex', 'claude', 'pi'].includes(provider)) return;
  const env = ctx.env ?? process.env;
  const data = path.dirname(path.resolve(ctx.config.stateDbPath));
  const cwd = info.workDir ?? ctx.store.getAgent(header.actorId)?.work_dir ?? process.cwd();
  const actor = sanitizePersistentHomeSegment(header.actorId, 'actor');
  const readers: NativeTranscriptReader[] = [];
  const add = (profile: NodeJS.ProcessEnv) => {
    const read = nativeTranscriptReader(provider, profile, cwd);
    if (read) readers.push(read);
  };
  const isolated = (root: string, slot: string) => {
    if (!path.isAbsolute(root)) return;
    const home = path.join(root, sanitizePersistentHomeSegment(slot, 'default'), actor);
    add({ HOME: home, USERPROFILE: home });
  };
  if (provider === 'agy') {
    const root = env.LEAF_AGY_HOMES_DIR?.trim() || path.join(data, 'agy-homes');
    const home = (process.platform === 'win32' && env.USERPROFILE) || env.HOME;
    const login = env.GEMINI_HOME?.trim() || (home && path.join(home, '.gemini'));
    if (login) isolated(root, localAgySlotId(path.resolve(login), info.runtimeId));
    if (info.runtimeId) isolated(root, info.runtimeId);
  } else if (info.runtimeId && !info.delegate) {
    isolated(path.join(data, 'harness-homes', provider), info.runtimeId);
  }
  if (info.delegate) {
    const root = env.LEAF_DELEGATE_HOMES_DIR?.trim() || path.join(env.LEAF_DATA_DIR || data, 'delegate-homes');
    isolated(root, info.runtimeId ? provider + '-' + info.runtimeId : provider);
  }
  // Local CLIs can use the desktop's already configured provider directory.
  add(env);
  return async (sessionId, prompt, cursor, options) => {
    for (const read of readers) {
      const found = await read(sessionId, prompt, cursor, options);
      if (found) return found;
    }
    return undefined;
  };
}

function atifTriggerText(request: TraceTurn['manifest']['requests'][number]): string {
  const messages = request.historyAndTools.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || message.role !== 'user' || typeof message.content !== 'string') continue;
    let text = message.content
      .replace(/<leaf-system-context>[\s\S]*?<\/leaf-system-context>/g, '')
      .replace(/<compact-handoff>[\s\S]*?<\/compact-handoff>/g, '')
      .replace(/<(?:memory|memory-delta|user-profile|world|world-delta)\b[^>]*>[\s\S]*?<\/(?:memory|memory-delta|user-profile|world|world-delta)>/gi, '')
      .replace(/<(?:memory|memory-delta|user-profile|world|world-delta)\b[^>]*\/>/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.includes('[cross-issue-redacted]')) continue;
    if (text) return text.slice(0, 1000);
  }
  return '';
}

function turnAtifSteps(turn: TraceTurn, stepOffset: number): unknown[] {
  const requests = [...turn.manifest.requests].sort((a, b) => a.at - b.at);
  return requests.map((req, j) => {
    const toolSteps = req.steps.filter((step) => step.kind === 'tool');
    const toolCalls = toolSteps.map((step, toolIndex) => ({
      tool_call_id: step.callId ?? `tool-${j}-${toolIndex + 1}`,
      function_name: step.toolName ?? 'tool',
      arguments: step.input,
    }));
    const results = toolSteps.map((step, toolIndex) => ({
      source_call_id: step.callId ?? `tool-${j}-${toolIndex + 1}`,
      content: step.output == null
        ? ''
        : typeof step.output === 'string' ? step.output : JSON.stringify(step.output),
      ...(step.status || step.exitCode !== undefined ? {
        extra: {
          ...(step.status ? { status: step.status } : {}),
          ...(step.exitCode !== undefined ? { exit_code: step.exitCode } : {}),
        },
      } : {}),
    }));
    const trigger = atifTriggerText(req);
    return {
      step_id: stepOffset + j + 1,
      source: 'agent',
      message: req.response ?? '',
      reasoning_content: req.steps.filter((s) => s.kind === 'thinking').map((s) => s.text ?? '').join('\n'),
      tool_calls: toolCalls,
      observation: { results },
      metadata: {
        turn_id: turn.turnId,
        message_id: turn.messageId,
        request_at: req.at,
        trigger: trigger ? { source: 'user', message: trigger } : null,
        system: req.systemPrompt ? { source: 'system', message_id: turn.messageId } : null,
        handoff: req.compactHandoff
          ? { source: 'system', message: req.compactHandoff }
          : req.inheritedFrom
            ? { source: 'system', message_id: req.inheritedFrom.messageId }
            : null,
      },
    };
  });
}

const HTML_PREFIX = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>回合轨迹</title><script data-theme-init>(()=>{try{const p=new URLSearchParams(location.search||'');const r=p.get('theme');let s='';try{const st=globalThis.localStorage;if(st){const o=st.getItem('leaf.traces.theme'),c=st.getItem('leaf.theme');s=(o==='dark'||o==='light')?o:(c==='dark'||c==='light'?c:'')}}catch{}const e=(r==='dark'||r==='light')?r:s;const d=globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches;const rt=document.documentElement;if(rt)rt.dataset.theme=e||(d?'dark':'light')}catch{}})()</script><style>
:root{color-scheme:light;--bg:#edf2ef;--sheet:#fbfcfa;--well:#f4f7f5;--bubble:#e5eee9;--selected:#d6e7df;--rule:#dfe5e2;--edge:#bfcac6;--strong:#172c29;--ink:#2e3937;--ink2:#45524f;--muted:#4c5d58;--accent:#056957;--accentInk:#f6fbf8;--warn:#854d12;--danger:#a43926;--shadow:0 14px 36px rgb(23 44 41 / .07);--radius:12px}*{box-sizing:border-box}html,body{margin:0;min-width:320px;background:var(--bg);color:var(--ink);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI Variable","Segoe UI","PingFang SC","Microsoft YaHei","Noto Sans SC",system-ui,sans-serif}body{padding:0}button,select{font:inherit;color:inherit}button{border:1px solid var(--edge);background:var(--sheet);border-radius:999px;padding:7px 11px;cursor:pointer}button:hover{background:var(--well)}button:focus-visible,select:focus-visible,.back:focus-visible,.turn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.shell{max-width:1540px;margin:auto;padding:25px clamp(14px,3vw,44px) 60px}.mast{display:flex;justify-content:space-between;gap:24px;align-items:flex-start;padding-bottom:20px;border-bottom:1px solid var(--rule)}.back{color:var(--accent);text-decoration:none;font-size:13px;display:inline-block}.kicker{font:11px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}h1{font-size:clamp(26px,3.3vw,42px);line-height:1.08;letter-spacing:-.045em;margin:8px 0 9px;font-weight:650;color:var(--strong)}.lede{max-width:790px;margin:0;color:var(--muted);font-size:15px}.top-meta{text-align:right;min-width:205px;color:var(--muted);font-size:12px}.top-meta strong{display:block;color:var(--strong);font-size:15px;margin-bottom:3px}.top-actions{display:flex;justify-content:flex-end;gap:7px;flex-wrap:wrap;margin-top:10px}.top-action{font-size:12px;padding:6px 10px;background:transparent}.top-action:hover{background:var(--well)}.toolbar{display:flex;align-items:center;gap:7px;flex-wrap:wrap;padding:14px 0;min-width:0;max-width:100%}.toolbar .kicker{margin-right:3px}.pill{border:1px solid var(--edge);border-radius:999px;padding:6px 10px;color:var(--muted);background:var(--sheet)}.pill.active,.pill[aria-pressed=true]{border-color:var(--accent);background:var(--selected);color:var(--accent);font-weight:650}.select-wrap{display:flex;align-items:center;gap:6px;flex-wrap:nowrap;min-width:0;max-width:100%}.select-wrap label{font-size:12px;color:var(--muted);white-space:nowrap;flex:none}select{border:1px solid var(--edge);border-radius:999px;padding:7px 28px 7px 10px;background:var(--sheet);min-width:0;max-width:min(320px,100%);overflow:hidden;text-overflow:ellipsis}.panel{background:var(--sheet);border:1px solid var(--rule);border-radius:var(--radius);min-width:0;box-shadow:var(--shadow)}.layout{display:grid;grid-template-columns:minmax(280px,31%) minmax(0,69%);gap:14px;align-items:start}.panel-head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding:13px 16px;border-bottom:1px solid var(--rule)}.panel-head h2{font-size:14px;line-height:1.25;margin:0;font-weight:650;color:var(--strong)}.panel-head span{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);white-space:nowrap}.mode-row{display:flex;gap:5px;flex-wrap:wrap;padding:10px 12px;border-bottom:1px solid var(--rule)}.mode-row button{font-size:11px;padding:5px 8px}.tree{padding:8px;max-height:calc(100vh - 270px);overflow:auto}.turn{display:block;width:100%;text-align:left;border:0;background:transparent;border-radius:9px;padding:11px 11px;margin:3px 0;cursor:pointer}.turn:hover{background:var(--well)}.turn.active{background:var(--selected)}.turn b{display:block;font-size:13px;font-weight:650;color:var(--strong);overflow-wrap:anywhere}.turn p,.turn .turn-preview{display:block;margin:3px 0 0;color:var(--muted);font-size:12px;line-height:1.42;overflow-wrap:anywhere}.turn small{display:block;margin-top:5px;color:var(--muted);font:10px ui-monospace,SFMono-Regular,Menlo,monospace}.turn .tag{display:inline-block;border-radius:999px;padding:2px 6px;margin:4px 4px 0 0;background:var(--well);color:var(--muted);font-size:10px}.turn.active .tag{background:var(--sheet)}.load-more{padding:12px 14px;text-align:center}.legend{padding:11px 15px;color:var(--muted);font-size:11px;border-top:1px solid var(--rule)}.legend span{display:inline-flex;align-items:center;gap:5px;margin:2px 10px 2px 0}.dot{width:7px;height:7px;border-radius:2px;display:inline-block}.detail{overflow:hidden}.detail-top{padding:16px 18px 13px}.node-eyebrow{display:flex;gap:8px;align-items:center;flex-wrap:wrap;color:var(--muted);font-size:12px}.trace-title{font-size:23px;line-height:1.18;letter-spacing:-.03em;margin:6px 0 4px;color:var(--strong);overflow-wrap:anywhere}.trace-sub{margin:0;color:var(--muted);max-width:920px;overflow-wrap:anywhere}.status-chip{display:inline-block;border:1px solid var(--edge);border-radius:999px;padding:4px 9px;color:var(--accent);background:var(--selected);font:11px ui-monospace,SFMono-Regular,Menlo,monospace}.callout{padding:10px 12px;background:#f8efd9;border:1px solid #d7bf86;border-radius:9px;margin-top:12px;font-size:12px;color:#5b4824}.waterline{border:1px solid var(--edge);border-radius:10px;background:var(--well);padding:12px;margin-top:15px}.waterline-head{display:flex;justify-content:space-between;align-items:baseline;gap:8px 12px;flex-wrap:wrap;margin-bottom:8px}.waterline-head b{font-size:13px;color:var(--strong)}.waterline-head span{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted)}.water-scopes{display:flex;gap:5px;flex-wrap:wrap;margin-bottom:8px}.water-scopes button{font-size:11px;padding:4px 9px;border-radius:999px;border:1px solid var(--edge);background:var(--sheet);color:var(--muted)}.water-scopes button[aria-pressed=true]{border-color:var(--accent);background:var(--selected);color:var(--accent);font-weight:650}.segments{display:flex;height:16px;gap:2px;border-radius:5px;overflow:hidden;background:var(--rule)}.segment{height:100%;min-width:4px;border:0;border-radius:0;padding:0;position:relative}.segment[data-key="system"]{background:#527b72}.segment[data-key="memory"]{background:#86b8a5}.segment[data-key="handoff"]{background:#b39b67}.segment[data-key="world"]{background:#8f978d}.segment[data-key="embed"]{background:#bc7658}.segment[data-key="history"]{background:#c39d52}.water-legend{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px 12px;margin-top:10px}.water-item{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;font-size:11px;color:var(--muted)}.water-item i{width:8px;height:8px;border-radius:2px;flex:none}.water-item b{color:var(--strong);font-weight:600;white-space:nowrap}.water-item small{font:10px ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap}.tabs{display:flex;gap:6px;flex-wrap:wrap;padding:8px 18px 10px}.tab{font-size:12px;padding:6px 11px;border-radius:999px;border:1px solid var(--edge);background:var(--sheet);color:var(--muted)}.tab[aria-selected=true]{background:var(--selected);color:var(--accent);font-weight:650}.tabpane{padding:0 18px 18px}.reading{border-top:1px solid var(--rule);padding:15px 0 0;margin-top:14px}.reading:first-child{border-top:0;margin-top:0}.reading h3{font-size:13px;margin:0 0 9px;font-weight:650;color:var(--strong)}.reading h3 small{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);font-weight:400;margin-left:7px}.section-card{border:1px solid var(--rule);border-radius:9px;padding:10px 11px;background:var(--well);margin:7px 0;min-width:0}.section-card h4{font-size:12px;margin:0 0 6px;color:var(--strong)}.content{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--sheet);border:1px solid var(--rule);border-radius:7px;padding:10px;max-height:300px;overflow:auto;font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}.quote{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.65}.muted{color:var(--muted)}.table-wrap{overflow-x:auto;max-width:100%}.scope-table{width:100%;border-collapse:collapse;font-size:12px}.scope-table th,.scope-table td{text-align:left;padding:8px 9px;border-bottom:1px solid var(--rule);vertical-align:top}.scope-table th{font:10px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);font-weight:400}.scope-ok{color:var(--accent)}.scope-no{color:var(--danger)}.steps{display:grid;gap:7px}.step{display:grid;grid-template-columns:32px 90px minmax(0,1fr) auto;gap:10px;align-items:start;border:1px solid var(--rule);border-radius:8px;padding:9px 10px;background:var(--well)}.step-no{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted)}.step-kind{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--accent)}.step p{white-space:pre-wrap;margin:0;font-size:12px;overflow-wrap:anywhere}.step small{font:10px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);white-space:nowrap}.annotation{border:1px solid #d49a80;padding:9px 10px;background:#f8e5dc;color:#3d2a23;border-radius:8px;margin:7px 0}.annotation .muted{color:#5a433a}.annotation-tools{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:12px}.annotation-form{display:grid;grid-template-columns:minmax(120px,.7fr) minmax(100px,.5fr) minmax(120px,.8fr);gap:7px;align-items:start;margin-top:8px}.annotation-form textarea{grid-column:1/-1;min-height:76px;resize:vertical;padding:8px 9px;border:1px solid var(--edge);border-radius:8px;background:var(--sheet);color:var(--ink);font:12px/1.5 inherit}.annotation-form input,.annotation-form select{width:100%;min-width:0;border-radius:8px;padding:7px 9px;background:var(--sheet)}.annotation-form-actions{grid-column:1/-1;display:flex;gap:7px}.annotation-form [data-annotation-error]{grid-column:1/-1;color:var(--danger);font-size:12px}.annotation-form[hidden]{display:none}.empty{padding:24px 14px;color:var(--muted);text-align:center}.diff-summary{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 10px}.diff-chip{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--rule);border-radius:8px;padding:4px 8px;background:var(--sheet);font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted)}.diff-chip.changed{border-color:var(--edge);color:var(--strong)}.diff-layer{margin-top:10px}.diff-layer h5{font-size:12px;margin:0 0 6px;color:var(--strong);display:flex;justify-content:space-between;align-items:baseline;gap:8px;flex-wrap:wrap}.diff-layer h5 small{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);font-weight:400}.diff-box{background:var(--sheet);border:1px solid var(--rule);border-radius:7px;overflow:auto;max-height:360px;font:12px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace}.diff-line{display:grid;grid-template-columns:20px minmax(0,1fr);padding:1px 8px;white-space:pre-wrap;overflow-wrap:anywhere}.diff-line i{font-style:normal;user-select:none;opacity:.8}.diff-add{background:#e3f3ea;color:#114a35}.diff-del{background:#fbe8e4;color:#7d2318}.diff-ctx{color:var(--ink2)}.diff-hunk{background:var(--well);color:var(--muted);padding:3px 10px;font-size:11px;border-top:1px solid var(--rule);border-bottom:1px solid var(--rule)}.footer{margin-top:18px;color:var(--muted);font-size:11px;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}@media(max-width:900px){.layout{grid-template-columns:minmax(0,1fr)}.tree{max-height:none}.water-legend{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:620px){.shell{padding:17px 11px 40px}.mast{display:block}.top-meta{text-align:left;min-width:0;margin-top:13px}.water-legend{grid-template-columns:minmax(0,1fr)}.tabs{padding:8px 11px 10px}.tabpane,.detail-top{padding-left:12px;padding-right:12px}.step{grid-template-columns:28px minmax(0,1fr)}.step p{grid-column:2}.step small{grid-column:2;white-space:normal;overflow-wrap:anywhere}.select-wrap{width:100%;min-width:0;max-width:100%;flex-wrap:nowrap}.select-wrap select{flex:1 1 0;width:0;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis}}
html[data-theme="dark"]{color-scheme:dark;--bg:#171c1d;--sheet:#202627;--well:#1b2122;--bubble:#293634;--selected:#2c423e;--rule:#303939;--edge:#465353;--strong:#e3ecea;--ink:#bdc8c6;--ink2:#abb8b6;--muted:#a8b7b3;--accent:#80c6af;--accentInk:#152820;--danger:#eda08d;--shadow:0 14px 36px rgb(0 0 0 / .18)}html[data-theme="dark"] .callout{background:#3c3525;border-color:#866c3c;color:#e0c98d}html[data-theme="dark"] .annotation{background:#422d25;color:#e6ece8;border-color:#8e5a48}html[data-theme="dark"] .annotation .muted{color:#d6b5a8}html[data-theme="dark"] .diff-add{background:#1d352d;color:#a9e5cd}html[data-theme="dark"] .diff-del{background:#3e2420;color:#f6b8ac}
${traceFlowStyles}
</style></head><body><main class="shell"><header class="mast"><div><a class="back" id="backLink" href="/">← 返回工作台</a><h1>回合轨迹</h1></div><div class="top-meta"><div class="top-actions"><button type="button" class="top-action" id="theme" aria-pressed="false">深色</button><button type="button" class="top-action" id="exportHtml">导出脱敏静态页</button><button type="button" class="top-action" id="exportAtif">导出 ATIF</button></div></div></header><nav class="toolbar" aria-label="轨迹过滤"><span class="select-wrap"><label for="actorSelect">角色</label><select id="actorSelect"><option value="">全部角色</option></select></span><span class="select-wrap"><label for="issueSelect">关联工单</label><select id="issueSelect"><option value="">全部工单</option></select></span><button type="button" class="pill active" aria-pressed="true" data-filter="all">全部回合</button><button type="button" class="pill" aria-pressed="false" data-filter="handoff">派单与压缩交接</button><button type="button" class="pill" aria-pressed="false" data-filter="annotated">已标病灶</button></nav><section class="layout"><aside class="panel"><div class="panel-head"><h2>回合记录</h2><span id="turnMeta"></span></div><div id="turns" class="tree"><div class="empty">加载中…</div></div></aside><section class="panel"><div id="detail" class="detail"><div class="empty">选择一个回合查看真实提示词栈</div></div></section></section><footer class="footer"><span>Context &amp; Trajectory X-Ray · 轨迹与交接按原工单脉络保留</span><span>支持离线静态页</span></footer></main><script>const INITIAL=`;
const HTML_SUFFIX = `;let overview,turns=[],selected,activeFilter='all',activeActorId='',activeIssueId='',activeTurnId='',activeMessageId='',unsettledNotice='',nextCursor=null,truncated=false,detailCache=new Map,activeTab='all',activeReqIdx=-1,compareLoadingId='',compareFailedIds=new Set;function resolveTheme(){try{const params=new URLSearchParams(typeof location==='object'&&location&&location.search?location.search:'');const req=params.get('theme');if(req==='dark'||req==='light')return req}catch{}let saved='';try{const st=globalThis.localStorage;if(st){const own=st.getItem('leaf.traces.theme'),cp=st.getItem('leaf.theme');saved=(own==='dark'||own==='light')?own:(cp==='dark'||cp==='light'?cp:'')}}catch{}if(saved)return saved;try{if(globalThis.matchMedia&&globalThis.matchMedia('(prefers-color-scheme: dark)').matches)return 'dark'}catch{}return 'light'}function applyTheme(mode){const next=mode==='dark'?'dark':'light';const root=document.documentElement;if(root&&root.dataset)root.dataset.theme=next;const btn=document.getElementById('theme');if(btn){if(typeof btn.setAttribute==='function')btn.setAttribute('aria-pressed',next==='dark'?'true':'false');btn.textContent=next==='dark'?'浅色':'深色'}return next}applyTheme(resolveTheme());const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const pretty=v=>{if(v===undefined||v===null)return '本轮没有单独记录';if(typeof v==='string')return v;try{return JSON.stringify(v,null,2)}catch{return String(v)}};async function api(u){const r=await fetch(u);if(!r.ok)throw Error('HTTP '+r.status);return r.json()}function save(name,text,type){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([text],{type}));a.download=name;a.click()}function normalizeTurnParam(raw){const t=String(raw||'').trim();if(!t)return '';const n=t.replace(/^(?:turn:){2,}/,'turn:');return n.startsWith('live:')?'':n}function readUrlFilters(){const src=new URLSearchParams(typeof location==='object'&&location&&location.search?location.search:'');const rawTurn=(src.get('turnId')||src.get('turn')||'').trim();const rawMsg=(src.get('messageId')||'').trim();const isMsgTurn=rawTurn.startsWith('msg-trace:');const messageId=(rawMsg||(isMsgTurn?rawTurn.slice(10).trim():'')).replace(/^msg-trace:/,'').trim();const turnId=isMsgTurn?'':normalizeTurnParam(rawTurn);return {actorId:(src.get('actorId')||src.get('actor')||'').trim(),issueId:(src.get('issueId')||src.get('issue')||'').trim(),turnId,messageId}}function clearTurnFilters(u){u.searchParams.delete('turnId');u.searchParams.delete('turn');u.searchParams.delete('messageId')}function syncUrlFilters(push){try{if(typeof location!=='object'||!location||!location.href||!globalThis.history)return;const fn=push&&typeof globalThis.history.pushState==='function'?globalThis.history.pushState:typeof globalThis.history.replaceState==='function'?globalThis.history.replaceState:null;if(!fn)return;const u=new URL(location.href);u.searchParams.delete('actor');u.searchParams.delete('issue');if(activeActorId)u.searchParams.set('actorId',activeActorId);else u.searchParams.delete('actorId');if(activeIssueId)u.searchParams.set('issueId',activeIssueId);else u.searchParams.delete('issueId');clearTurnFilters(u);fn.call(globalThis.history,null,'',u.toString())}catch{}}function forwardParams(u){if(activeActorId)u.searchParams.set('actorId',activeActorId);if(activeIssueId)u.searchParams.set('issueId',activeIssueId)}function getVisibleTurns(){let list=turns.filter(t=>!t?.offlineOnly);if(INITIAL){if(activeActorId)list=list.filter(t=>Boolean(t&&t.actorId===activeActorId));if(activeIssueId)list=list.filter(t=>Boolean(t&&Array.isArray(t.issueIds)&&t.issueIds.includes(activeIssueId)))}if(activeFilter==='handoff')list=list.filter(t=>Boolean(t&&t.hasHandoff));if(activeFilter==='annotated')list=list.filter(t=>Number(t?.annotationCount||0)>0||(Array.isArray(t?.annotations)&&t.annotations.length>0));return list}function sectionValue(r,key){if(key==='system'&&!r.systemPrompt&&r.inheritedSystemPrompt)return r.inheritedSystemPrompt;if(key==='memory'&&!r.memories?.block&&r.inheritedMemories)return r.inheritedMemories;if(r[key]!==undefined)return r[key];return key==='system'?r.systemPrompt:key==='memory'?r.memories:key==='handoff'?r.compactHandoff:key==='world'?r.worldSnapshot:key==='embed'?r.embeds:r.historyAndTools}function charsFor(r,key){const n=Number(r?.sizes?.[key]?.chars);return Number.isFinite(n)?n:0}function tokensFor(r,key){const n=Number(r?.sizes?.[key]?.estimatedTokens);return Number.isFinite(n)?n:Math.ceil(charsFor(r,key)/4)}function summarizeRequests(list,fallbackSizes){const keys=['system','memory','handoff','world','embed','history'];const sizes={},inheritedSizes={};let hasInherited=false,inheritedFrom=null;for(const k of keys){const chars=list.length?list.reduce((s,r)=>s+charsFor(r,k),0):Number(fallbackSizes?.[k]?.chars||0);const tokens=list.length?list.reduce((s,r)=>s+tokensFor(r,k),0):Number(fallbackSizes?.[k]?.estimatedTokens||0);sizes[k]={chars,estimatedTokens:tokens};const ic=list.reduce((m,r)=>Math.max(m,Number(r?.inheritedSizes?.[k]?.chars||0)),0);const it=list.reduce((m,r)=>Math.max(m,Number(r?.inheritedSizes?.[k]?.estimatedTokens||0)),0);if(ic>0||it>0)inheritedSizes[k]={chars:ic,estimatedTokens:it}}for(const r of list){if(r&&(r.inheritedSystemPrompt||r.inheritedMemories)){hasInherited=true;if(!inheritedFrom&&r.inheritedFrom)inheritedFrom=r.inheritedFrom}}return {sizes,inheritedSizes,hasInherited,inheritedFrom}}
function formatDate(ts){
  const date=new Date(/^\\d+$/.test(String(ts))?Number(ts):ts);
  if(!Number.isFinite(date.getTime()))return '';
  const pad=n=>String(n).padStart(2,'0');
  return date.getFullYear()+'-'+pad(date.getMonth()+1)+'-'+pad(date.getDate())+' '+pad(date.getHours())+':'+pad(date.getMinutes())+':'+pad(date.getSeconds());
}
function requestModeName(req){
  if(req.mode==='api')return 'API 直连';
  if(req.mode!=='cli')return '';
  if(req.kind==='resume')return '续接会话';
  if(req.kind==='steer')return '同轮追加';
  return '新建会话';
}
function cleanTriggerText(value){if(typeof value!=='string')return '';return value.replace(/<leaf-system-context>[\\s\\S]*?<\\/leaf-system-context>/g,'').replace(/<compact-handoff>[\\s\\S]*?<\\/compact-handoff>/g,'').replace(/<(?:memory|memory-delta|user-profile|world|world-delta)\\b[^>]*>[\\s\\S]*?<\\/(?:memory|memory-delta|user-profile|world|world-delta)>/gi,'').replace(/<(?:memory|memory-delta|user-profile|world|world-delta)\\b[^>]*\\/>/gi,'').replace(/\\s+/g,' ').trim().slice(0,240)}function triggerText(t){const headline=String(t?.headline||'');for(const candidate of [t?.triggerPreview,t?.preview]){const text=cleanTriggerText(candidate);if(text&&text!==headline)return text}for(const req of t?.manifest?.requests||[]){const messages=req?.historyAndTools?.messages||[];for(let i=messages.length-1;i>=0;i--){if(messages[i]?.role!=='user')continue;const text=cleanTriggerText(messages[i]?.content);if(text&&text!==headline)return text}}return ''}async function applyScopeChange(nextActorId,nextIssueId,pushHistory){detailCache.clear();compareFailedIds.clear();activeActorId=nextActorId||'';activeIssueId=nextIssueId||'';activeTurnId='';activeMessageId='';unsettledNotice='';if(INITIAL){syncUrlFilters(false);const visible=getVisibleTurns();if(!selected||!visible.some(t=>t.messageId===selected.messageId)){selected=visible[0]||null;activeTab='all';activeReqIdx=-1;drawDetail()}drawSelectors();drawTurns();return}syncUrlFilters(pushHistory);try{const u=new URL('/api/traces/overview',location.origin);forwardParams(u);overview=await api(u);turns=overview.turns||[];nextCursor=overview.nextCursor||null;const visible=getVisibleTurns();selected=null;drawSelectors();drawTurns();if(visible[0])await selectTurn(visible[0]);else drawDetail()}catch{const root=document.getElementById('turns');if(root)root.innerHTML='<div class="empty">加载失败，请稍后重试</div>'}}function drawSelectors(){const a=document.getElementById('actorSelect'),i=document.getElementById('issueSelect');if(a&&overview){const actors=overview.actors||[];a.innerHTML='<option value="">全部角色</option>'+actors.map(x=>'<option value="'+esc(x.id)+'" '+(x.id===activeActorId?'selected':'')+'>'+esc(x.name||x.id)+(x.parentId?' ↳':'')+'</option>').join('');a.value=activeActorId;a.onchange=()=>{applyScopeChange(a.value,activeIssueId,true)}}if(i&&overview){i.innerHTML='<option value="">全部工单</option>'+(overview.issues||[]).map(x=>'<option value="'+esc(x.id)+'" '+(x.id===activeIssueId?'selected':'')+'>'+esc(x.id+' · '+(x.title||''))+'</option>').join('');i.value=activeIssueId;i.onchange=()=>{applyScopeChange(activeActorId,i.value,true)}}}function drawTurns(centerCurrent=false){const root=document.getElementById('turns'),meta=document.getElementById('turnMeta');if(!root)return;const activeEl=typeof document.activeElement==='object'?document.activeElement:null;const restoreId=activeEl&&typeof root.contains==='function'&&root.contains(activeEl)&&activeEl.dataset?(activeEl.dataset.id||''):'';const visible=getVisibleTurns();if(meta){const sidebarTurns=turns.filter(t=>!t?.offlineOnly);meta.textContent=visible.length+(visible.length!==sidebarTurns.length?' / '+sidebarTurns.length:'')+(truncated?' · 已截断':'');}const listHtml=visible.map(t=>{const isActive=selected?.messageId===t.messageId;const headline=String(t.headline||t.preview||t.actorName||t.actorId);const selectedSeq=Number(activeMessageId.split(':').at(-1));const selectedDelivery=isActive&&Array.isArray(selected?.deliveries)?selected.deliveries.find(row=>Number(row.seq)===selectedSeq)||selected.deliveries.at(-1):undefined;const assistantHeadline=selectedDelivery?.text||headline;const trigger=triggerText(t);const preview=trigger&&trigger!==assistantHeadline?'<b><span>user</span>'+esc(trigger)+'</b>':'';return '<button type="button" class="turn '+(isActive?'active':'')+'" data-id="'+esc(t.messageId)+'" aria-current="'+(isActive?'true':'false')+'">'+preview+'<span class="turn-preview"><span>assistant</span>'+esc(assistantHeadline)+'</span><small>'+esc(t.actorName||t.actorId)+' · '+esc(formatDate(t.createdAt))+' · '+esc(t.model||'')+'</small>'+(isActive&&t.pinned?'<span class="tag">当前查看</span>':'')+(t.detailsReclaimed?'<span class="tag">详情已回收</span>':'')+(t.hasHandoff?'<span class="tag">交接</span>':'')+(Number(t.annotationCount||0)>0?'<span class="tag">已标病灶</span>':'')+'</button>'}).join('');const moreHtml=(!INITIAL&&nextCursor)?'<div class="load-more"><button type="button" id="loadMore">加载更多</button></div>':'';root.innerHTML=(listHtml||'<div class="empty">暂无轨迹</div>')+moreHtml;const nodes=root.querySelectorAll('.turn');nodes.forEach(x=>x.onclick=async()=>{const target=visible.find(t=>t.messageId===x.dataset.id);if(!target)return;try{await selectTurn(target)}catch{const d=document.getElementById('detail');if(d)d.innerHTML='<div class="empty">加载回合失败</div>'}});
if(restoreId){
  const hit=Array.from(nodes).find(el=>el.dataset?.id===restoreId);
  hit?.focus?.({preventScroll:true});
}
const currentNode=centerCurrent&&Array.from(nodes).find(el=>el.dataset?.id===selected?.messageId);
if(currentNode){
  // In the single-column layout the list lives below the entire trace.
  // Center the row in the list without taking the reader away from Input.
  if(globalThis.matchMedia?.('(max-width:900px)').matches){
    const item=currentNode.getBoundingClientRect(),list=root.getBoundingClientRect();
    root.scrollTop+=item.top-list.top+(item.height-list.height)/2;
  }else currentNode.scrollIntoView?.({block:'center',container:'nearest'});
}
const more=document.getElementById('loadMore');if(more)more.onclick=async()=>{more.disabled=true;try{const u=new URL('/api/traces/overview',location.origin);forwardParams(u);u.searchParams.set('cursor',nextCursor);const page=await api(u);const seen=new Set(turns.map(t=>t.messageId));turns=turns.concat((page.turns||[]).filter(t=>!seen.has(t.messageId)));nextCursor=page.nextCursor||null;truncated=Boolean(page.hasMore);drawTurns()}catch{more.disabled=false}}}
async function selectTurn(t){if(!t)return;unsettledNotice='';if(t.manifest){selected=t}else if(INITIAL){selected=t}else if(detailCache.has(t.messageId)){selected=detailCache.get(t.messageId)}else{const loaded=await api(detailPath(t.messageId));detailCache.set(t.messageId,loaded);selected=loaded}activeTab='all';activeReqIdx=-1;drawTurns(true);drawDetail()}
async function selectAnchor(id,kind){
  if(!id)return false;
  const target=getVisibleTurns().find(t=>kind==='turn'?(t.turnId===id||t.messageId===id):t.messageId===id);
  if(target){await selectTurn(target);return true}
  if(INITIAL)return false;
  try{
    let found;
    if(kind==='turn'){
      const u=new URL('/api/traces/overview',location.origin);
      forwardParams(u);
      u.searchParams.set('turnId',id);
      u.searchParams.set('limit','1');
      found=(await api(u)).turns?.[0];
    }else{
      found=detailCache.get(id)||await api(detailPath(id));
      if(found)detailCache.set(found.messageId||id,found);
    }
    if(!found)return false;
    const foundActor=overview?.actors?.find(a=>a.id===found.actorId);
    const foundIsWorker=foundActor ? Boolean(foundActor.parentId) : found.actorId !== '__leaf_release_canary__';
    if(!activeActorId && found.actorId && foundIsWorker){
      activeActorId=found.actorId;
      const scoped=new URL('/api/traces/overview',location.origin);
      forwardParams(scoped);
      const page=await api(scoped);
      turns=page.turns||[];
      nextCursor=page.nextCursor||null;
      overview=page;
      drawSelectors();
    }
    if(!turns.some(t=>t.messageId===found.messageId))turns.unshift({...found,pinned:true});
    await selectTurn(found);
    return true;
  }catch{return false}
}
${traceFlowScript}
function memoryMarkup(value){const memories=value&&typeof value==='object'?value:{};const included=Array.isArray(memories.included)?memories.included:[];const excluded=Array.isArray(memories.excluded)?memories.excluded:[];const rows=included.map(pin=>'<tr><td class="scope-ok">命中</td><td>'+esc(pin.id||'')+'</td><td>'+esc(pin.topic||'')+'</td><td>'+esc(pin.chars??'')+'</td><td>已纳入</td></tr>').concat(excluded.map(pin=>'<tr><td class="scope-no">排除</td><td>'+esc(pin.id||'')+'</td><td>'+esc(pin.topic||'')+'</td><td>—</td><td>'+esc(pin.reason||'未纳入')+'</td></tr>')).join('');const table=rows?'<div class="table-wrap"><table class="scope-table"><thead><tr><th>状态</th><th>笔记 ID</th><th>主题</th><th>字符</th><th>原因</th></tr></thead><tbody>'+rows+'</tbody></table></div>':'';const block=typeof memories.block==='string'?memories.block:'本轮没有单独记录';return table+'<div class="content">'+esc(block)+'</div>'}function sectionBody(req,key){const value=sectionValue(req,key);return key==='memory'&&value&&typeof value==='object'?memoryMarkup(value):'<div class="content">'+esc(pretty(value))+'</div>'}function sectionCaption(req,key){const actualChars=charsFor(req,key),actualTokens=tokensFor(req,key),inheritedChars=Number(req?.inheritedSizes?.[key]?.chars||0),inheritedTokens=Number(req?.inheritedSizes?.[key]?.estimatedTokens||0);if((key==='system'||key==='memory')&&actualChars===0&&inheritedChars>0)return '沿用首轮 '+inheritedChars+' 字符 · '+inheritedTokens+' tokens（本轮增量 0）';return actualChars+' 字符 · '+actualTokens+' tokens'}function layerTextForReq(req,key){const v=sectionValue(req,key);if(v===undefined||v===null)return '';if(key==='memory'){if(typeof v==='string')return v;if(typeof v==='object'){const b=typeof v.block==='string'?v.block:'';if(b)return b;const inc=Array.isArray(v.included)?v.included:[],exc=Array.isArray(v.excluded)?v.excluded:[];if(!inc.length&&!exc.length)return '';return inc.map(p=>'+ '+(p.id||'')+' '+(p.topic||'')).concat(exc.map(p=>'- '+(p.id||'')+' ('+(p.reason||'excluded')+')')).join('\\n')}return ''}if(key==='embed'){if(!Array.isArray(v)||!v.length)return '';return v.map(e=>{const head='['+(e?.kind||'embed')+(e?.id?':'+e.id:'')+']';const body=typeof e?.expanded==='string'?e.expanded:(typeof e?.original==='string'?e.original:pretty(e));return head+'\\n'+body}).join('\\n\\n')}return typeof v==='string'?v:pretty(v)}function layerTextForTurn(turn,key,reqIdx){
  const list=turn?.manifest?.requests||[];
  const req=list[reqIdx]||list.at(-1);
  return req?layerTextForReq(req,key):'';
}
function computeLineDiff(beforeText,afterText){const norm=s=>String(s||'').replace(/\\r\\n/g,'\\n');const bNorm=norm(beforeText),aNorm=norm(afterText);if(bNorm===aNorm)return null;const a=bNorm?bNorm.split('\\n'):[],b=aNorm?aNorm.split('\\n'):[];let p=0;while(p<a.length&&p<b.length&&a[p]===b[p])p++;let s=0;while(s<a.length-p&&s<b.length-p&&a[a.length-1-s]===b[b.length-1-s])s++;const midA=a.slice(p,a.length-s),midB=b.slice(p,b.length-s),ops=[];for(let i=0;i<p;i++)ops.push({t:'eq',v:a[i]});const m=midA.length,n=midB.length;if(m*n<=200000){const w=n+1,dp=new Array((m+1)*w).fill(0);for(let i=m-1;i>=0;i--){const row=i*w,next=(i+1)*w;for(let j=n-1;j>=0;j--){dp[row+j]=midA[i]===midB[j]?dp[next+j+1]+1:(dp[next+j]>=dp[row+j+1]?dp[next+j]:dp[row+j+1])}}let i=0,j=0;while(i<m&&j<n){if(midA[i]===midB[j]){ops.push({t:'eq',v:midA[i++]});j++}else if(dp[(i+1)*w+j]>=dp[i*w+j+1]){ops.push({t:'del',v:midA[i++]})}else{ops.push({t:'add',v:midB[j++]})}}while(i<m)ops.push({t:'del',v:midA[i++]});while(j<n)ops.push({t:'add',v:midB[j++]})}else{const cap=200;for(let i=0;i<Math.min(m,cap);i++)ops.push({t:'del',v:midA[i]});if(m>cap)ops.push({t:'hunk',v:'… 省略旧版剩余 '+(m-cap)+' 行 …'});for(let j=0;j<Math.min(n,cap);j++)ops.push({t:'add',v:midB[j]});if(n>cap)ops.push({t:'hunk',v:'… 省略新版剩余 '+(n-cap)+' 行 …'})}for(let i=a.length-s;i<a.length;i++)ops.push({t:'eq',v:a[i]});return ops}function renderLineDiffHtml(ops){const ctx=2,keep=new Array(ops.length).fill(false);for(let i=0;i<ops.length;i++){if(ops[i].t!=='eq'){for(let k=Math.max(0,i-ctx);k<=Math.min(ops.length-1,i+ctx);k++)keep[k]=true}}const out=[];let i=0;while(i<ops.length){if(ops[i].t==='eq'&&!keep[i]){let j=i;while(j<ops.length&&ops[j].t==='eq'&&!keep[j])j++;out.push('<div class="diff-hunk">@@ … 折叠 '+(j-i)+' 行未变内容 … @@</div>');i=j;continue}const op=ops[i++];if(op.t==='hunk'){out.push('<div class="diff-hunk">'+esc(op.v)+'</div>');continue}const cls=op.t==='add'?'diff-add':op.t==='del'?'diff-del':'diff-ctx';const sign=op.t==='add'?'+':op.t==='del'?'-':' ';out.push('<div class="diff-line '+cls+'"><i>'+sign+'</i><span>'+esc(op.v)+'</span></div>')}return '<div class="diff-box">'+out.join('')+'</div>'}function formatSignedDelta(n){return (n>0?'+':'')+n}function ensurePreviousLoaded(prevId,currentId){if(!prevId||INITIAL||detailCache.has(prevId)||compareLoadingId===prevId||compareFailedIds.has(prevId))return;compareLoadingId=prevId;api(detailPath(prevId)).then(loaded=>{if(loaded)detailCache.set(prevId,loaded);if(compareLoadingId===prevId)compareLoadingId='';if(selected&&selected.messageId===currentId&&activeTab==='world')drawDetail()}).catch(()=>{compareFailedIds.add(prevId);if(compareLoadingId===prevId)compareLoadingId='';if(selected&&selected.messageId===currentId&&activeTab==='world')drawDetail()})}function renderCompareCard(previous,currentTurn,currentSummary){const diffLayers=[['handoff','压缩交接'],['world','外部状态 <world>'],['memory','置顶记忆'],['system','系统提示词'],['embed','引用展开 ![[…]]']];const prevLoaded=previous?.manifest?previous:(previous?detailCache.get(previous.messageId):null);if(!prevLoaded){
    const failed=compareFailedIds.has(previous.messageId);
    if(!failed)ensurePreviousLoaded(previous.messageId,currentTurn.messageId);
    return '<div class="muted">'+(failed?'无法加载上一轮详情。':'正在加载上一轮上下文…')+'</div>';
  }
  if(prevLoaded.detailsReclaimed||!prevLoaded.manifest.requests.length)return '<div class="muted">上一轮详情不可用。</div>';
  const prevSummary=summarizeRequests(prevLoaded.manifest.requests.slice(-1));const chips=[],blocks=[];for(const [key,label] of diffLayers){const pChars=effectiveSize(prevSummary,key,"chars"),cChars=effectiveSize(currentSummary,key,"chars"),dChars=cChars-pChars;const pTok=effectiveSize(prevSummary,key,"estimatedTokens"),cTok=effectiveSize(currentSummary,key,"estimatedTokens"),dTok=cTok-pTok;const diffOps=computeLineDiff(layerTextForTurn(prevLoaded,key,-1),layerTextForTurn(currentTurn,key,activeReqIdx));const changed=Boolean(diffOps||dChars!==0||dTok!==0);const statusNote=diffOps?(dChars===0?' · 内容已变':''):' · 未变';chips.push('<span class="diff-chip'+(changed?' changed':'')+'"><b>'+esc(label)+'</b> '+pChars+' → '+cChars+' 字符 ('+formatSignedDelta(dChars)+') · '+pTok+' → '+cTok+' tok ('+formatSignedDelta(dTok)+')'+statusNote+'</span>');if(diffOps){blocks.push('<div class="diff-layer" data-diff-layer="'+key+'"><h5><span>'+esc(label)+'</span><small>'+pChars+' → '+cChars+' 字符 ('+formatSignedDelta(dChars)+') · '+pTok+' → '+cTok+' tok ('+formatSignedDelta(dTok)+')</small></h5>'+renderLineDiffHtml(diffOps)+'</div>')}}let bodyHtml='';if(blocks.length){bodyHtml=blocks.join('')}else{bodyHtml='<div class="muted">与上一轮相比，上述 5 个上下文层原文均无变化。</div>'}const prevTitle=String(prevLoaded.headline||prevLoaded.preview||prevLoaded.messageId||'上一轮');return '<div class="section-card" data-compare-card><h4>相邻上一轮对照 <span class="muted">'+esc(prevTitle)+' · '+(prevLoaded.headline===currentTurn.headline?'标题未变':'标题已变')+'</span></h4><div class="diff-summary">'+chips.join('')+'</div>'+bodyHtml+'</div>'}function renderRequest(req,n){
  const labels=activeTab==='scope'?[['system','系统提示词'],['memory','置顶记忆']]:[['handoff','压缩交接'],['world','外部状态 &lt;world&gt;']];
  const cards=labels.map(([key,label])=>'<div class="section-card"><h4>'+label+' <span class="muted">'+sectionCaption(req,key)+'</span></h4>'+sectionBody(req,key)+'</div>').join('');
  return '<div class="reading"><h3>请求 '+(n+1)+' · '+esc(req.model)+' · '+esc(requestModeName(req))+'</h3>'+cards+'</div>';
}
function drawDetail(){const d=document.getElementById('detail');if(!d)return;if(!selected){d.innerHTML='<div class="empty">'+esc(unsettledNotice||'选择一个回合查看真实提示词栈')+'</div>';return}const reqs=selected.manifest?.requests||[];if(activeReqIdx>=reqs.length)activeReqIdx=-1;const first=reqs[0]||{};const scopedReqs=activeReqIdx>=0&&reqs[activeReqIdx]?[reqs[activeReqIdx]]:reqs;const summary=summarizeRequests(scopedReqs,activeReqIdx<0?selected.sizes:null);const keys=['system','memory','handoff','world','embed','history'];const names=['系统提示词','置顶记忆','压缩交接','外部状态 &lt;world&gt;','引用展开 ![[…]]','本轮输入与工具历史'];const totalChars=keys.reduce((sum,k)=>sum+charsFor(summary,k),0);const totalTokens=keys.reduce((sum,k)=>sum+tokensFor(summary,k),0);
const hasCompression=selected.hasHandoff||reqs.some(req=>req.compactHandoff);
const picker=reqs.length>1?'<button type="button" data-req="-1" aria-pressed="'+(activeReqIdx<0)+'">全轮 · '+reqs.length+' 次请求</button>'+
  reqs.map((_,idx)=>'<button type="button" data-req="'+idx+'" aria-pressed="'+(activeReqIdx===idx)+'">请求 '+(idx+1)+'</button>').join(''):'';
const badge=hasCompression?'<span class="handoff-badge">含压缩交接</span>':'';
const scopeControls=picker||badge?'<div class="water-scopes" role="group" aria-label="请求范围">'+picker+badge+'</div>':'';
const bars=keys.map((k,n)=>'<button type="button" class="segment" data-key="'+k+'" style="flex:'+Math.max(1,charsFor(summary,k))+'" title="'+names[n]+'"></button>').join('');const legend=keys.map((k,n)=>'<div class="water-item"><i style="background:'+['#527b72','#86b8a5','#b39b67','#8f978d','#bc7658','#c39d52'][n]+'"></i><b>'+names[n]+'</b><small>'+sectionCaption(summary,k)+'</small></div>').join('');const inherited=summary.hasInherited;const inheritNote=inherited?'<div class="callout">本轮为 CLI 会话续跑，系统提示词与置顶记忆沿用自同会话首轮（未在本轮增量重发） <button type="button" data-anchor="'+esc(summary.inheritedFrom?.messageId||first.inheritedFrom?.messageId||'')+'">查看会话首轮</button></div>':'';const anns=selected.annotations||[];const annotationOptions=[['system','系统提示词'],['memory','置顶记忆'],['handoff','压缩交接'],['world','外部状态'],['embed','引用展开'],['history','输入与工具历史'],['thinking','思考'],['tool','工具'],['turn','整轮']];const annotationEditor=!INITIAL?'<div class="annotation-tools"><button type="button" class="top-action" data-annotation-open> '+(anns.length?'改标注':'标病灶')+'</button></div><div class="annotation-form" data-annotation-form hidden><select data-annotation-section aria-label="病灶分类">'+annotationOptions.map(([value,label])=>'<option value="'+value+'">'+label+'</option>').join('')+'</select><select data-annotation-severity aria-label="严重度"><option value="info">记录</option><option value="warn">警告</option><option value="risk">风险</option></select><input data-annotation-tag placeholder="标签（可选）"><textarea data-annotation-summary placeholder="记录上下文失焦、冗余注入或漏召回的具体证据…"></textarea><div class="annotation-form-actions"><button type="button" data-annotation-save>保存标注</button><button type="button" data-annotation-cancel>取消</button></div><div data-annotation-error></div></div>':'';const annHtml=(activeTab==='all'||activeTab==='input')&&anns.length?'<div class="reading"><h3>诊断标注</h3>'+anns.map(a=>'<div class="annotation"><b>'+esc(a.tag||'病灶')+' · '+esc(a.severity||'info')+'</b><br>'+esc(a.summary||'')+'<div class="muted">证据：'+esc((a.evidence_refs||[]).join(', '))+'</div></div>').join('')+'</div>':'';const previous=activeTab==='world'?previousTurn():null;
const compareHtml=previous?renderCompareCard(previous,selected,summarizeRequests(scopedReqs.slice(-1))):'';
const timeline=inputTimeline(scopedReqs);
const renderedReqs=scopedReqs.length
  ? activeTab==='scope'||activeTab==='world'
    ? renderRequest(scopedReqs.at(-1),activeReqIdx<0?reqs.length-1:activeReqIdx)
    : renderFlow(scopedReqs,timeline)
  : '<div class="empty trace-reclaimed">'+(selected.detailsReclaimed?'<strong>本轮详情已回收</strong><br>仅保留回合摘要，原始请求与执行步骤已不可读。':'本轮请求详情不可用。')+'</div>'+renderOutput();
const tabs=[['all','完整轨迹'],['scope','提示词与记忆作用域'],['world','上下文对比']];

const modes=activeReqIdx<0&&selected.requestKinds?.length?selected.requestKinds:[...new Set(scopedReqs.map(req=>req.mode+'·'+req.kind))];
const modeLabels=[...new Set(scopedReqs.map(requestModeName).filter(Boolean))];
const info='<div class="node-eyebrow"><span class="status-chip">'+esc(selected.actorName||selected.actorId)+'</span>'+
  '<strong>'+esc(scopedReqs.at(-1)?.model||selected.model)+'</strong><span title="'+esc(modes.join(' / '))+'">'+esc(modeLabels.join(' / ')||requestModeName(selected))+'</span>'+
  '<span>'+esc(formatDate(selected.createdAt))+'</span><button type="button" class="top-action turn-jump" data-show-turns>跳到回合列表 ↓</button>'+annotationEditor+'</div>';
const usage=totalChars+' 字符 · '+totalTokens+' tokens';
const rounds=timeline.roundCount+' 轮未压缩上下文）';
const metricCaption=reqs.length>1
  ?activeReqIdx<0?'本轮 '+reqs.length+' 次请求共新增 '+usage+'（含前文共 '+rounds:'请求 '+(activeReqIdx+1)+' 新增 '+usage
  :timeline.roundCount>1?'本轮新增 '+usage+'（含首轮与前文共 '+rounds:'本轮请求 '+usage;
const sizeInfo='<details class="metrics"><summary>'+metricCaption+'</summary><div class="waterline"><div class="segments">'+bars+'</div><div class="water-legend">'+legend+'</div>'
  +(inherited?'<p class="muted">本轮实发增量 '+totalTokens+' tokens（另沿用会话首轮前缀 '+((summary.inheritedSizes?.system?.estimatedTokens||0)+(summary.inheritedSizes?.memory?.estimatedTokens||0))+' tokens）</p>':'')+inheritNote+'</div></details>';
d.innerHTML='<div class="detail-top">'+info+(reqs.length?sizeInfo+scopeControls:'')+'</div>'
  +(reqs.length?'<div class="tabs" role="tablist">'+tabs.map(([key,name])=>'<button class="tab" data-tab="'+key+'" role="tab" aria-selected="'+(activeTab===key)+'">'+name+'</button>').join('')+'</div>':'')
  +'<div class="tabpane">'+compareHtml+renderedReqs+annHtml+'</div>';
d.querySelectorAll('button[data-anchor]').forEach(btn=>{btn.onclick=async()=>{try{await selectAnchor(btn.getAttribute('data-anchor')||'')}catch{}}});d.querySelectorAll('button[data-show-turns]').forEach(btn=>{btn.onclick=()=>{const panel=document.querySelector('aside.panel');if(panel&&typeof panel.scrollIntoView==='function')panel.scrollIntoView({block:'start'})}});d.querySelectorAll('button[data-tab]').forEach(btn=>{btn.onclick=()=>{activeTab=btn.getAttribute('data-tab')||'all';drawDetail()}});d.querySelectorAll('button[data-req]').forEach(btn=>{btn.onclick=()=>{const raw=Number(btn.getAttribute('data-req'));activeReqIdx=Number.isInteger(raw)&&raw>=0&&raw<reqs.length?raw:-1;drawDetail()}});d.querySelectorAll('button[data-key]').forEach(btn=>{btn.onclick=()=>{const key=btn.getAttribute('data-key')||'';activeTab=key==='system'||key==='memory'?'scope':key==='handoff'||key==='world'?'world':key==='embed'||key==='history'?'input':'all';drawDetail()}});const annotationForm=d.querySelectorAll('[data-annotation-form]')[0];const annotationOpen=d.querySelectorAll('[data-annotation-open]')[0];const annotationCancel=d.querySelectorAll('[data-annotation-cancel]')[0];const annotationSave=d.querySelectorAll('[data-annotation-save]')[0];bindFlow(d,reqs,timeline.native);if(annotationOpen&&annotationForm)annotationOpen.onclick=()=>{annotationForm.hidden=false;const summaryField=annotationForm.querySelectorAll('[data-annotation-summary]')[0];if(summaryField&&typeof summaryField.focus==='function')summaryField.focus()};if(annotationCancel&&annotationForm)annotationCancel.onclick=()=>{annotationForm.hidden=true};if(annotationSave&&annotationForm)annotationSave.onclick=async()=>{const section=annotationForm.querySelectorAll('[data-annotation-section]')[0]?.value||'turn';const severity=annotationForm.querySelectorAll('[data-annotation-severity]')[0]?.value||'info';const tag=annotationForm.querySelectorAll('[data-annotation-tag]')[0]?.value?.trim()||'病灶';const summary=annotationForm.querySelectorAll('[data-annotation-summary]')[0]?.value?.trim()||'';const error=annotationForm.querySelectorAll('[data-annotation-error]')[0];if(!summary){if(error)error.textContent='请先写下可复核的证据';return}annotationSave.disabled=true;try{const response=await fetch('/api/traces/annotations',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({actor_id:selected.actorId,message_id:selected.messageId,issue_id:activeIssueId||((selected.issueIds||[]).length===1?selected.issueIds[0]:null),section,severity,tag,summary,evidence_refs:[],created_by:'trace-xray'})});if(!response.ok)throw Error('HTTP '+response.status);const created=await response.json();selected.annotations=[...(selected.annotations||[]),created];selected.annotationCount=selected.annotations.length;const header=turns.find(t=>t.messageId===selected.messageId);if(header)header.annotationCount=selected.annotationCount;drawTurns();drawDetail()}catch{if(error)error.textContent='保存失败，请稍后重试'}finally{annotationSave.disabled=false}}}
function bindFilters(){document.querySelectorAll('button[data-filter]').forEach(btn=>{btn.onclick=()=>{activeFilter=btn.dataset.filter||'all';document.querySelectorAll('button[data-filter]').forEach(b=>{const on=b===btn;b.classList.toggle('active',on);if(typeof b.setAttribute==='function')b.setAttribute('aria-pressed',on?'true':'false')});const visible=getVisibleTurns();if(selected&&!visible.some(t=>t.messageId===selected.messageId)){if(visible[0]){selectTurn(visible[0]);return}selected=null;drawDetail()}drawTurns()}})}function buildLocalAtif(list){let stepId=0;const ordered=[...list].sort((a,b)=>Number(a?.createdAt||0)-Number(b?.createdAt||0)||String(a?.messageId||'').localeCompare(String(b?.messageId||'')));return {schema_version:'ATIF-v1.8',agent:{name:'Leaf Agent',version:'1'},metadata:{truncated:Boolean(truncated),next_cursor:nextCursor,total_turns:ordered.length},truncated:Boolean(truncated),next_cursor:nextCursor,steps:ordered.flatMap(t=>(t.manifest?.requests||[]).slice().sort((a,b)=>(a.at||0)-(b.at||0)).map((r,j)=>{const tools=(r.steps||[]).filter(s=>s.kind==='tool');const calls=tools.map((s,k)=>({tool_call_id:s.callId||('tool-'+j+'-'+(k+1)),function_name:s.toolName||'tool',arguments:s.input}));const results=tools.map((s,k)=>({source_call_id:s.callId||('tool-'+j+'-'+(k+1)),content:s.output===undefined||s.output===null?'':typeof s.output==='string'?s.output:pretty(s.output),...(s.status||s.exitCode!==undefined?{extra:{...(s.status?{status:s.status}:{}),...(s.exitCode!==undefined?{exit_code:s.exitCode}:{})}}:{})}));const user=(r.historyAndTools?.messages||[]).slice().reverse().find(m=>m?.role==='user');return {step_id:++stepId,source:'agent',message:r.response??'',reasoning_content:(r.steps||[]).filter(s=>s.kind==='thinking').map(s=>s.text??'').join('\\n'),tool_calls:calls,observation:{results},metadata:{turn_id:t.turnId,message_id:t.messageId,request_at:r.at,trigger:user?.content?{source:'user',message:cleanTriggerText(user.content)}:null,system:r.systemPrompt?{source:'system',message_id:t.messageId}:null,handoff:r.compactHandoff?{source:'system',message:r.compactHandoff}:null}}}))}}
async function boot(){bindFilters();const isFile=typeof location==='object'&&location&&location.protocol==='file:';const backLink=document.getElementById('backLink');if(backLink&&(INITIAL||isFile)){backLink.style.display='none';if(typeof backLink.removeAttribute==='function')backLink.removeAttribute('href')}try{const f=readUrlFilters();activeActorId=f.actorId;activeIssueId=f.issueId;activeTurnId=f.turnId;activeMessageId=f.messageId;unsettledNotice='';if(INITIAL){overview=INITIAL.overview;turns=INITIAL.turns||[];truncated=Boolean(INITIAL.truncated);const x=document.getElementById('exportHtml');if(x)x.style.display='none'}else{const u=new URL('/api/traces/overview',location.origin);forwardParams(u);overview=await api(u);turns=overview.turns||[];nextCursor=overview.nextCursor||null}drawSelectors();drawTurns();const visible=getVisibleTurns();const target=f.messageId||f.turnId;const targetKind=f.messageId?'message':'turn';const hit=target?visible.find(t=>f.messageId?(t.messageId===f.messageId):(t.turnId===f.turnId||t.messageId===f.turnId)):visible[0];if(target&&!hit){const found=await selectAnchor(target,targetKind)||(f.messageId&&f.turnId&&await selectAnchor(f.turnId,'turn'));if(!found){selected=null;unsettledNotice='该回合正在运行或尚未落库，左侧已展示最近已落库的回合轨迹';drawDetail()}}else if(hit)await selectTurn(hit);else drawDetail()}catch{const root=document.getElementById('turns');if(root)root.innerHTML='<div class="empty">加载失败，请稍后重试</div>'}}if(typeof globalThis.addEventListener==='function'){globalThis.addEventListener('popstate',()=>{const f=readUrlFilters();applyScopeChange(f.actorId,f.issueId,false)});globalThis.addEventListener('storage',e=>{if(!e||e.key==='leaf.theme'||e.key==='leaf.traces.theme')applyTheme(resolveTheme())})}const themeButton=document.getElementById('theme');if(themeButton)themeButton.onclick=()=>{const root=document.documentElement;if(!root)return;const next=applyTheme(root.dataset.theme==='dark'?'light':'dark');try{globalThis.localStorage?.setItem('leaf.traces.theme',next)}catch{}try{if(typeof location==='object'&&location&&location.href&&globalThis.history&&typeof globalThis.history.replaceState==='function'){const u=new URL(location.href);if(u.searchParams.has('theme')){u.searchParams.set('theme',next);globalThis.history.replaceState(null,'',u.toString())}}}catch{}};const htmlButton=document.getElementById('exportHtml');if(htmlButton)htmlButton.onclick=async()=>{if(INITIAL)return;const u=new URL('/api/traces/export',location.origin);forwardParams(u);u.searchParams.set('format','html');u.searchParams.set('profile','published');if(selected?.messageId)u.searchParams.set('includeTurnId',selected.messageId);if(activeFilter==='handoff')u.searchParams.set('handoff','1');if(activeFilter==='annotated')u.searchParams.set('annotated','1');save('traces.html',await(await fetch(u)).text(),'text/html')};const atifButton=document.getElementById('exportAtif');if(atifButton)atifButton.onclick=async()=>{if(INITIAL){save('traces.atif.json',JSON.stringify(buildLocalAtif(getVisibleTurns()),null,2),'application/json');return}const u=new URL('/api/traces/export',location.origin);forwardParams(u);u.searchParams.set('format','atif');u.searchParams.set('profile','published');if(selected?.messageId)u.searchParams.set('includeTurnId',selected.messageId);if(activeFilter==='handoff')u.searchParams.set('handoff','1');if(activeFilter==='annotated')u.searchParams.set('annotated','1');save('traces.atif.json',JSON.stringify(await api(u),null,2),'application/json')};boot()</script></body></html>`;
function htmlDocument(data?: unknown): string {
  const initial = data === undefined ? 'null' : escapeInlineJson(json(data));
  return HTML_PREFIX + initial + HTML_SUFFIX;
}

export async function streamTraceExport(
  r: { ctx: Pick<RouteRequest['ctx'], 'store'>; res: ExportWritableStream },
  turns: readonly TraceTurnHeader[],
  meta: {
    issueId?: string;
    profile: boolean;
    format: string;
    hasMore: boolean;
    nextCursor: string | null;
    loadTurn?: (header: TraceTurnHeader) => Promise<TraceTurn>;
  },
): Promise<void> {
  const { ctx, res } = r;
  const { profile, format, hasMore, nextCursor } = meta;
  // Published HTML keeps its issue-scoped inline history for compatibility.
  // A private static page can instead carry each retained session turn once
  // and let the viewer resolve ordered references, avoiding N copies of the
  // same long native transcript in every visible turn.
  const privateHtml = format === 'html' && !profile;
  const history = format === 'html'
    ? (privateHtml ? 'refs' : new Set(turns.map(turn => turn.messageId)))
    : 'none';
  const loadTurn = meta.loadTurn ?? ((header: TraceTurnHeader) => readTraceTurnOrUnavailable(
    ctx as RouteRequest['ctx'], header, meta.issueId, history, profile,
  ));
  // The timeline is intentionally newest-first for browsing. ATIF is a
  // replay artifact, so establish one chronological order before assigning
  // step IDs and loading bodies.
  const exportTurns = format === 'atif'
    ? [...turns].sort((a, b) => a.createdAt - b.createdAt || a.messageId.localeCompare(b.messageId))
    : turns;
  const writer = createStreamWriteController(res);
  try {
    if (writer.aborted) return;
    const firstSlice = exportTurns.slice(0, MAX_CAS_CONCURRENCY);
    const firstBatch = await mapWithConcurrency(
      firstSlice,
      MAX_CAS_CONCURRENCY,
      (t) => loadTurn(t),
      () => writer.aborted,
    );
    if (writer.aborted) return;

    const stringMemo = new Map<string, string>();
    const boundedMemo = (): Map<string, string> => {
      if (stringMemo.size > 2048) stringMemo.clear();
      return stringMemo;
    };

    const transform = (turn: TraceTurn) => {
      const scoped = profile ? scopeTraceTurn(turn, meta.issueId) : turn;
      if (meta.issueId) scoped.annotations = scoped.annotations.filter(a => inExportScope(a, meta.issueId));
      const memo = boundedMemo();
      return profile ? publishedTurn(scoped, memo) : redactTracePayload(scoped, memo);
    };

    const loadBatch = async (start: number): Promise<Array<TraceTurn | undefined> | null> => {
      if (writer.aborted) return null;
      const batch = await mapWithConcurrency(
        exportTurns.slice(start, start + MAX_CAS_CONCURRENCY),
        MAX_CAS_CONCURRENCY,
        (t) => loadTurn(t),
        () => writer.aborted,
      );
      return writer.aborted ? null : batch;
    };

    if (format === 'html') {
      const overview = traceOverview(ctx.store.db, [...exportTurns]);
      const overviewPayload = profile
        ? scrubPublished(overview, boundedMemo())
        : redactTracePayload(overview, boundedMemo());
      res.statusCode = 200;
      res.setHeader?.('Content-Type', 'text/html; charset=utf-8');
      res.setHeader?.(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'",
      );
      if (
        !(await writer.write(
          HTML_PREFIX
            + '{"overview":'
            + escapeInlineJson(json(overviewPayload))
            + ',"truncated":'
            + (hasMore ? 'true' : 'false')
            + ',"nextCursor":'
            + escapeInlineJson(json(nextCursor))
            + ',"turns":[',
        ))
      ) {
        return;
      }
      let written = 0;
      const sessionRefs = new Set<string>();
      const visibleMessageIds = new Set(exportTurns.map(turn => turn.messageId));
      const emitHtmlBatch = async (batch: Array<TraceTurn | undefined>): Promise<boolean> => {
        for (const turn of batch) {
          if (!turn || writer.aborted) return false;
          if (privateHtml) for (const id of turn.sessionMessageIds ?? []) sessionRefs.add(id);
          const prefix = written > 0 ? ',' : '';
          written += 1;
          if (!(await writer.write(prefix + escapeInlineJson(json(transform(turn)))))) {
            return false;
          }
        }
        return !writer.aborted;
      };
      if (!(await emitHtmlBatch(firstBatch))) return;
      for (let i = MAX_CAS_CONCURRENCY; i < exportTurns.length; i += MAX_CAS_CONCURRENCY) {
        const batch = await loadBatch(i);
        if (!batch || !(await emitHtmlBatch(batch))) return;
      }
      if (privateHtml && sessionRefs.size) {
        const hiddenHeaders: TraceTurnHeader[] = [];
        for (const messageId of sessionRefs) {
          if (visibleMessageIds.has(messageId)) continue;
          const header = listTraceTurns(ctx.store.db, { messageId })[0];
          if (header) hiddenHeaders.push(header);
        }
        const hiddenTurns = await mapWithConcurrency(
          hiddenHeaders,
          MAX_CAS_CONCURRENCY,
          header => readTraceTurnOrUnavailable(ctx as RouteRequest['ctx'], header, undefined, 'none', false),
          () => writer.aborted,
        );
        if (writer.aborted) return;
        for (const turn of hiddenTurns) {
          if (!turn) continue;
          turn.offlineOnly = true;
          const prefix = written > 0 ? ',' : '';
          written += 1;
          if (!(await writer.write(prefix + escapeInlineJson(json(transform(turn)))))) return;
        }
      }
      await writer.end(']}' + HTML_SUFFIX);
      return;
    }

    if (format === 'atif') {
      res.statusCode = 200;
      res.setHeader?.('Content-Type', 'application/json; charset=utf-8');
      if (
        !(await writer.write(
          '{"schema_version":"ATIF-v1.8","agent":{"name":"Leaf Agent","version":"1"},"metadata":{"truncated":'
            + (hasMore ? 'true' : 'false')
            + ',"next_cursor":'
            + json(nextCursor)
            + ',"total_turns":'
            + String(exportTurns.length)
            + '},"truncated":'
            + (hasMore ? 'true' : 'false')
            + ',"next_cursor":'
            + json(nextCursor)
            + ',"steps":[',
        ))
      ) {
        return;
      }
      let stepWritten = 0;
      let stepOffset = 0;
      const emitAtifBatch = async (batch: Array<TraceTurn | undefined>): Promise<boolean> => {
        for (const turn of batch) {
          if (!turn || writer.aborted) return false;
          const steps = turnAtifSteps(transform(turn), stepOffset);
          stepOffset += steps.length;
          for (const step of steps) {
            const prefix = stepWritten > 0 ? ',' : '';
            stepWritten += 1;
            if (!(await writer.write(prefix + json(step)))) {
              return false;
            }
          }
        }
        return !writer.aborted;
      };
      if (!(await emitAtifBatch(firstBatch))) return;
      for (let i = MAX_CAS_CONCURRENCY; i < exportTurns.length; i += MAX_CAS_CONCURRENCY) {
        const batch = await loadBatch(i);
        if (!batch || !(await emitAtifBatch(batch))) return;
      }
      await writer.end(']}');
      return;
    }

    res.statusCode = 200;
    res.setHeader?.('Content-Type', 'application/json; charset=utf-8');
    if (
      !(await writer.write(
        '{"truncated":'
          + (hasMore ? 'true' : 'false')
          + ',"nextCursor":'
          + json(nextCursor)
          + ',"turns":[',
      ))
    ) {
      return;
    }
    let written = 0;
    const emitJsonBatch = async (batch: Array<TraceTurn | undefined>): Promise<boolean> => {
      for (const turn of batch) {
        if (!turn || writer.aborted) return false;
        const prefix = written > 0 ? ',' : '';
        written += 1;
        if (!(await writer.write(prefix + json(transform(turn))))) {
          return false;
        }
      }
      return !writer.aborted;
    };
    if (!(await emitJsonBatch(firstBatch))) return;
    for (let i = MAX_CAS_CONCURRENCY; i < exportTurns.length; i += MAX_CAS_CONCURRENCY) {
      const batch = await loadBatch(i);
      if (!batch || !(await emitJsonBatch(batch))) return;
    }
    await writer.end(']}');
  } finally {
    writer.dispose();
  }
}

export async function handleTraces(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, pathname, url } = r;
  const viewer = pathname === '/traces' && method === 'GET';
  const exportRoute = pathname === '/api/traces/export' && method === 'GET';
  if (!viewer && !pathname.startsWith('/api/traces/')) return false;
  if (viewer || exportRoute) setTraceSecurityHeaders(res);
  if (!admitAuth(ctx, req, res, 'owner')) return true;
  if (viewer) {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'");
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(htmlDocument());
    return true;
  }
  const q = url.searchParams;
  const filter = {
    actorId: q.get('actorId') || q.get('actor') || undefined,
    issueId: q.get('issueId') || q.get('issue') || undefined,
    messageId: q.get('messageId') || undefined,
    turnId: normalizeTurnQueryParam(q.get('turnId') || q.get('turn')),
    published: parseBoolParam(q.get('published')),
    handoffOnly: parseBoolParam(q.get('handoff')),
    annotatedOnly: parseBoolParam(q.get('annotated')),
    cursor: q.get('cursor') || undefined,
  };
  if (pathname === '/api/traces/overview' && method === 'GET') {
    const limit = parseBoundedLimit(q.get('limit'), DEFAULT_TRACE_TURN_LIMIT, MAX_TRACE_TURN_LIMIT);
    const page = listTraceTurnsPage(ctx.store.db, { ...filter, limit });
    sendJson(res, 200, redactTracePayload({
      ...traceOverview(ctx.store.db, page.turns, {
        includeRecent: true,
        selectedActorId: filter.actorId,
        selectedIssueId: filter.issueId,
      }),
      turns: page.turns,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    }, new Map()));
    return true;
  }
  if (pathname === '/api/traces/annotations' && method === 'GET') {
    sendJson(res, 200, { annotations: redactTracePayload(listTraceAnnotations(ctx.store.db, filter), new Map()) });
    return true;
  }
  if (pathname === '/api/traces/annotations' && method === 'POST') {
    assertOriginCsrfHeaders(req);
    const body = await readJsonBody(req, 64 * 1024);
    const input = body as unknown as TraceAnnotationInput;
    if (!input.actor_id || !input.message_id || !input.section || !input.tag || !input.summary || !Array.isArray(input.evidence_refs)) {
      sendError(res, 400, 'BAD_REQUEST', 'Invalid trace annotation');
      return true;
    }
    const normalizedInput: TraceAnnotationInput =
      typeof input.issue_id === 'string' && input.issue_id.trim() === ''
        ? { ...input, issue_id: null }
        : input;
    sendJson(res, 201, redactTracePayload(await ctx.bridge.createTraceAnnotation(normalizedInput), new Map()));
    return true;
  }
  const annMatch = /^\/api\/traces\/annotations\/([^/]+)$/.exec(pathname);
  if (annMatch && method === 'DELETE') {
    assertOriginCsrfHeaders(req);
    sendJson(res, 200, await ctx.bridge.deleteTraceAnnotation(decodeURIComponent(annMatch[1]!)));
    return true;
  }
  const turnMatch = /^\/api\/traces\/turns\/([^/]+)$/.exec(pathname);
  if (turnMatch && method === 'GET') {
    const rawId = decodeURIComponent(turnMatch[1]!);
    const normalizedTurn = normalizeTurnQueryParam(rawId);
    const scope = { actorId: filter.actorId, issueId: filter.issueId, limit: 1 };
    const headers = listTraceTurns(ctx.store.db, { ...scope, messageId: rawId });
    const header = headers[0] ?? (normalizedTurn ? listTraceTurns(ctx.store.db, { ...scope, turnId: normalizedTurn })[0] : undefined);
    if (!header) {
      sendError(res, 404, 'NOT_FOUND', 'Trace not found');
      return true;
    }
    const turn = await readTraceTurn(ctx.store.db, ctx.store.tracesDir, header, {
      issueId: filter.issueId,
      nativeReader: info => retainedNativeReader(ctx, header, info),
    });
    sendJson(res, 200, redactTracePayload(turn, new Map()));
    return true;
  }
  const actorMatch = /^\/api\/traces\/actors\/([^/]+)$/.exec(pathname);
  if (actorMatch && method === 'GET') {
    const actorId = decodeURIComponent(actorMatch[1]!);
    const wantsFull = parseBoolParam(q.get('full')) || q.get('summary') === '0';
    const limit = wantsFull
      ? parseBoundedLimit(q.get('limit'), DEFAULT_ACTOR_FULL_LIMIT, MAX_ACTOR_FULL_LIMIT)
      : parseBoundedLimit(q.get('limit'), DEFAULT_TRACE_TURN_LIMIT, MAX_TRACE_TURN_LIMIT);
    const page = listTraceTurnsPage(ctx.store.db, {
      actorId,
      published: parseBoolParam(q.get('published')),
      handoffOnly: filter.handoffOnly,
      annotatedOnly: filter.annotatedOnly,
      cursor: filter.cursor,
      limit,
    });
    const turns = wantsFull
      ? await mapWithConcurrency(page.turns, MAX_CAS_CONCURRENCY, (t) =>
          readTraceTurn(ctx.store.db, ctx.store.tracesDir, t, { history: 'none' }),
        )
      : page.turns;
    sendJson(res, 200, redactTracePayload({
      ...traceOverview(ctx.store.db, page.turns, {
        includeRecent: true,
        selectedActorId: actorId,
      }),
      turns,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    }, new Map()));
    return true;
  }
  if (exportRoute) {
    const profile = q.get('profile') === 'published';
    const limit = parseBoundedLimit(q.get('limit'), DEFAULT_EXPORT_LIMIT, MAX_EXPORT_LIMIT);
    const page = listTraceTurnsPage(ctx.store.db, {
      actorId: filter.actorId,
      issueId: filter.issueId,
      turnId: filter.turnId,
      messageId: filter.messageId,
      published: profile,
      handoffOnly: filter.handoffOnly,
      annotatedOnly: filter.annotatedOnly,
      cursor: filter.cursor,
      limit,
    });
    let exportPage = page;
    // The browser can open an older turn through an anchor while the visible
    // timeline remains on its newest page. Include that selected body in an
    // export without narrowing the entire export to a one-turn exact match.
    const includeTurnId = normalizeTurnQueryParam(q.get('includeTurnId') || q.get('includeTurn'));
    if (includeTurnId && !page.turns.some(turn => turn.messageId === includeTurnId || turn.turnId === includeTurnId)) {
      const selected = listTraceTurnsPage(ctx.store.db, {
        actorId: filter.actorId,
        issueId: filter.issueId,
        turnId: includeTurnId,
        published: profile,
        handoffOnly: filter.handoffOnly,
        annotatedOnly: filter.annotatedOnly,
        limit: 1,
      }).turns[0];
      if (selected) {
        const merged = [...page.turns, selected].sort((a, b) => b.createdAt - a.createdAt || b.messageId.localeCompare(a.messageId));
        exportPage = { ...page, turns: merged };
      }
    }
    await streamTraceExport(r, exportHeaders(ctx, exportPage.turns, filter.issueId), {
      issueId: filter.issueId,
      profile,
      format: q.get('format') || 'json',
      hasMore: exportPage.hasMore,
      nextCursor: exportPage.nextCursor,
    });
    return true;
  }
  return false;
}

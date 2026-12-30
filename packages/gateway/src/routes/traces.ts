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
  traceOverview,
  TraceUnavailableError,
  type TraceAnnotation,
  type TraceAnnotationInput,
  type TraceMemories,
  type TraceOverview,
  type TraceTurn,
  type TraceTurnHeader,
} from '../../../store/src/index.ts';
import { redactSecretValue } from '../../../platform/src/index.ts';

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
  return text
    .replace(/\x60<(memory|user-profile|world(?:-delta)?)>\x60/gi, '[$1]')
    .replace(/(?:<|&lt;)(memory|user-profile|world(?:-delta)?)(?:\s[^<>]*?)?(?<!\/)(?:>|&gt;)[\s\S]*?(?:(?:<|&lt;)\/\1\s*(?:>|&gt;)|$)/gi, '[$1]')
    .replace(/\b(?:ssh|https?|wss?):\/\/[^\s"'<>]+/gi, '[host]')
    // Match both email and scp-style user@host:path, including single-label hosts.
    .replace(/(?<![\w.%+-])[\w.%+-]+@(?:[\w.-]+|\[[\da-f:]+\])(?::[^\s"'<>]+)?/gi, '[address]')
    .replace(/(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)(?::\d+)?/g, '[ip]')
    .replace(/(?:[A-Za-z]:)?[\\/][^\s"']+/g, '[path]');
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

function scrubPublished(value: TraceOverview | TraceTurn): unknown {
  const redacted = redactSecretValue(value);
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
        if (/^(hostname|host|pid|ppid|process(?:Id|Path)|cwd|workDir)$/i.test(childKey)) continue;
        if (/^(?:inherited)?memories$/i.test(childKey) && child != null) {
          out[childKey] = scrub(publishedMemories(child as TraceMemories));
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

function publishedTurn(turn: TraceTurn): TraceTurn {
  return scrubPublished(turn) as TraceTurn;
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
): Promise<TraceTurn> {
  try {
    return await readTraceTurn(ctx.store.db, ctx.store.tracesDir, header);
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

function turnAtifSteps(turn: TraceTurn, turnIndex: number): unknown[] {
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
    return {
    step_id: turnIndex * 1000 + j + 1,
    source: 'agent',
    message: req.response ?? '',
    reasoning_content: req.steps.filter((s) => s.kind === 'thinking').map((s) => s.text ?? '').join('\n'),
    tool_calls: toolCalls,
    observation: { results },
    };
  });
}

const HTML_PREFIX = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Context 与执行轨迹解剖台</title><style>
:root{color-scheme:light;--bg:#edf2ef;--sheet:#fbfcfa;--well:#f4f7f5;--bubble:#e5eee9;--selected:#d6e7df;--rule:#dfe5e2;--edge:#bfcac6;--strong:#172c29;--ink:#2e3937;--ink2:#45524f;--muted:#4c5d58;--accent:#056957;--accentInk:#f6fbf8;--warn:#854d12;--danger:#a43926;--shadow:0 14px 36px rgb(23 44 41 / .07);--radius:12px}*{box-sizing:border-box}html,body{margin:0;min-width:320px;background:var(--bg);color:var(--ink);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI Variable","Segoe UI","PingFang SC","Microsoft YaHei","Noto Sans SC",system-ui,sans-serif}body{padding:0}button,select{font:inherit;color:inherit}button{border:1px solid var(--edge);background:var(--sheet);border-radius:999px;padding:7px 11px;cursor:pointer}button:hover{background:var(--well)}button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.shell{max-width:1540px;margin:auto;padding:25px clamp(14px,3vw,44px) 60px}.mast{display:flex;justify-content:space-between;gap:24px;align-items:flex-start;padding-bottom:20px;border-bottom:1px solid var(--rule)}.back{color:var(--accent);text-decoration:none;font-size:13px}.kicker{font:11px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}h1{font-size:clamp(26px,3.3vw,42px);line-height:1.08;letter-spacing:-.045em;margin:8px 0 9px;font-weight:650;color:var(--strong)}.lede{max-width:790px;margin:0;color:var(--muted);font-size:15px}.top-meta{text-align:right;min-width:205px;color:var(--muted);font-size:12px}.top-meta strong{display:block;color:var(--strong);font-size:15px;margin-bottom:3px}.toolbar{display:flex;align-items:center;gap:7px;flex-wrap:wrap;padding:14px 0}.toolbar .kicker{margin-right:3px}.pill{border:1px solid var(--edge);border-radius:999px;padding:6px 10px;color:var(--muted);background:var(--sheet)}.pill.active,.pill[aria-pressed=true]{border-color:var(--accent);background:var(--selected);color:var(--accent);font-weight:650}.select-wrap{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;max-width:100%}.select-wrap label{font-size:12px;color:var(--muted);white-space:nowrap;flex:none}select{border:1px solid var(--edge);border-radius:999px;padding:7px 28px 7px 10px;background:var(--sheet);min-width:0;max-width:100%}.panel{background:var(--sheet);border:1px solid var(--rule);border-radius:var(--radius);min-width:0;box-shadow:var(--shadow)}.layout{display:grid;grid-template-columns:minmax(280px,31%) minmax(0,69%);gap:14px;align-items:start}.panel-head{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:13px 16px;border-bottom:1px solid var(--rule)}.panel-head h2{font-size:14px;line-height:1.25;margin:0;font-weight:650;color:var(--strong)}.panel-head span{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);white-space:nowrap}.mode-row{display:flex;gap:5px;flex-wrap:wrap;padding:10px 12px;border-bottom:1px solid var(--rule)}.mode-row button{font-size:11px;padding:5px 8px}.tree{padding:8px;max-height:calc(100vh - 270px);overflow:auto}.turn{border-radius:9px;padding:11px 11px;margin:3px 0;cursor:pointer}.turn:hover{background:var(--well)}.turn.active{background:var(--selected)}.turn b{display:block;font-size:13px;font-weight:650;color:var(--strong)}.turn p{margin:3px 0 0;color:var(--muted);font-size:12px;line-height:1.42;overflow-wrap:anywhere}.turn small{display:block;margin-top:5px;color:var(--muted);font:10px ui-monospace,SFMono-Regular,Menlo,monospace}.turn .tag{display:inline-block;border-radius:999px;padding:2px 6px;margin:4px 4px 0 0;background:var(--well);color:var(--muted);font-size:10px}.turn.active .tag{background:var(--sheet)}.load-more{padding:12px 14px;text-align:center}.legend{padding:11px 15px;color:var(--muted);font-size:11px;border-top:1px solid var(--rule)}.legend span{display:inline-flex;align-items:center;gap:5px;margin:2px 10px 2px 0}.dot{width:7px;height:7px;border-radius:2px;display:inline-block}.detail{overflow:hidden}.detail-top{padding:16px 18px 13px}.node-eyebrow{display:flex;gap:8px;align-items:center;flex-wrap:wrap;color:var(--muted);font-size:12px}.trace-title{font-size:23px;line-height:1.18;letter-spacing:-.03em;margin:6px 0 4px;color:var(--strong)}.trace-sub{margin:0;color:var(--muted);max-width:920px}.status-chip{display:inline-block;border:1px solid var(--edge);border-radius:999px;padding:4px 9px;color:var(--accent);background:var(--selected);font:11px ui-monospace,SFMono-Regular,Menlo,monospace}.callout{padding:10px 12px;background:#f8efd9;border:1px solid #d7bf86;border-radius:9px;margin-top:12px;font-size:12px;color:#5b4824}.waterline{border:1px solid var(--edge);border-radius:10px;background:var(--well);padding:12px;margin-top:15px}.waterline-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;margin-bottom:8px}.waterline-head b{font-size:13px;color:var(--strong)}.waterline-head span{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted)}.segments{display:flex;height:16px;gap:2px;border-radius:5px;overflow:hidden;background:var(--rule)}.segment{height:100%;min-width:4px;border:0;border-radius:0;padding:0;position:relative}.segment[data-key="system"]{background:#527b72}.segment[data-key="memory"]{background:#86b8a5}.segment[data-key="handoff"]{background:#b39b67}.segment[data-key="world"]{background:#8f978d}.segment[data-key="embed"]{background:#bc7658}.segment[data-key="history"]{background:#c39d52}.water-legend{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px 12px;margin-top:10px}.water-item{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;font-size:11px;color:var(--muted)}.water-item i{width:8px;height:8px;border-radius:2px;flex:none}.water-item b{color:var(--strong);font-weight:600;white-space:nowrap}.water-item small{font:10px ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap}.tabs{display:flex;gap:6px;flex-wrap:wrap;padding:8px 18px 10px}.tab{font-size:12px;padding:6px 11px;border-radius:999px;border:1px solid var(--edge);background:var(--sheet);color:var(--muted)}.tab[aria-selected=true]{background:var(--selected);color:var(--accent);font-weight:650}.tabpane{padding:0 18px 18px}.reading{border-top:1px solid var(--rule);padding:15px 0 0;margin-top:14px}.reading:first-child{border-top:0;margin-top:0}.reading h3{font-size:13px;margin:0 0 9px;font-weight:650;color:var(--strong)}.reading h3 small{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);font-weight:400;margin-left:7px}.section-card{border:1px solid var(--rule);border-radius:9px;padding:10px 11px;background:var(--well);margin:7px 0}.section-card h4{font-size:12px;margin:0 0 6px;color:var(--strong)}.content{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--sheet);border:1px solid var(--rule);border-radius:7px;padding:10px;max-height:300px;overflow:auto;font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}.quote{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.65}.muted{color:var(--muted)}.scope-table{width:100%;border-collapse:collapse;font-size:12px}.scope-table th,.scope-table td{text-align:left;padding:8px 9px;border-bottom:1px solid var(--rule);vertical-align:top}.scope-table th{font:10px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);font-weight:400}.scope-ok{color:var(--accent)}.scope-no{color:var(--danger)}.steps{display:grid;gap:7px}.step{display:grid;grid-template-columns:32px 90px minmax(0,1fr) auto;gap:10px;align-items:start;border:1px solid var(--rule);border-radius:8px;padding:9px 10px;background:var(--well)}.step-no{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted)}.step-kind{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--accent)}.step p{margin:0;font-size:12px;overflow-wrap:anywhere}.step small{font:10px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);white-space:nowrap}.annotation{border:1px solid #d49a80;padding:9px 10px;background:#f8e5dc;color:#3d2a23;border-radius:8px;margin:7px 0}.annotation .muted{color:#5a433a}.empty{padding:24px 14px;color:var(--muted);text-align:center}.footer{margin-top:18px;color:var(--muted);font-size:11px;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}@media(max-width:900px){.layout{grid-template-columns:1fr}.tree{max-height:none}.water-legend{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:620px){.shell{padding:17px 11px 40px}.mast{display:block}.top-meta{text-align:left;margin-top:13px}.water-legend{grid-template-columns:1fr}.tabs{padding:8px 11px 10px}.tabpane,.detail-top{padding-left:12px;padding-right:12px}.step{grid-template-columns:28px 1fr}.step p{grid-column:2}.step small{grid-column:2}.select-wrap{width:100%;min-width:0;max-width:100%}select{max-width:100%;min-width:0;flex:1}}
html[data-theme="dark"]{color-scheme:dark;--bg:#171c1d;--sheet:#202627;--well:#1b2122;--bubble:#293634;--selected:#2c423e;--rule:#303939;--edge:#465353;--strong:#e3ecea;--ink:#bdc8c6;--ink2:#abb8b6;--muted:#a8b7b3;--accent:#80c6af;--accentInk:#152820;--danger:#eda08d;--shadow:0 14px 36px rgb(0 0 0 / .18)}html[data-theme="dark"] .callout{background:#3c3525;border-color:#866c3c;color:#e0c98d}html[data-theme="dark"] .annotation{background:#422d25;color:#e6ece8;border-color:#8e5a48}html[data-theme="dark"] .annotation .muted{color:#d6b5a8}
</style></head><body><main class="shell"><header class="mast"><div><a class="back" href="/">← 返回工作台</a><div class="kicker" style="margin-top:18px">Context &amp; Trajectory X-Ray</div><h1>Context 与执行轨迹解剖台</h1><p class="lede">还原每一次模型请求的真实提示词栈、记忆作用域、引用展开、世界快照与执行步骤</p></div><div class="top-meta"><strong>Context X-Ray</strong><span>保留原始上下文与交接脉络</span></div></header><nav class="toolbar" aria-label="轨迹过滤"><span class="select-wrap"><label for="actorSelect">角色</label><select id="actorSelect"><option value="">全部角色</option></select></span><span class="select-wrap"><label for="issueSelect">关联工单</label><select id="issueSelect"><option value="">全部工单</option></select></span><button class="pill active" aria-pressed="true" data-filter="all">全部回合</button><button class="pill" aria-pressed="false" data-filter="handoff">派单与压缩交接</button><button class="pill" aria-pressed="false" data-filter="annotated">已标病灶</button><button class="pill" id="theme">浅色 / 深色</button><button class="pill" id="exportHtml">导出脱敏静态页</button><button class="pill" id="exportAtif">导出 ATIF</button></nav><section class="layout"><aside class="panel"><div class="panel-head"><h2>执行回合与交接脉络</h2><span id="turnMeta"></span></div><div id="turns"><div class="empty">加载中…</div></div><div class="legend"><span><i class="dot" style="background:#527b72"></i>正常回合</span><span><i class="dot" style="background:#bc7658"></i>含交接</span><span><i class="dot" style="background:#b39b67"></i>已标病灶</span></div></aside><section class="panel"><div id="detail" class="detail"><div class="empty">选择一个回合查看真实提示词栈</div></div></section></section><footer class="footer"><span>Context &amp; Trajectory X-Ray · 轨迹与交接按原工单脉络保留</span><span>支持离线静态页</span></footer></main><script>const INITIAL=`;
const HTML_SUFFIX = `;let overview,turns=[],selected,activeFilter='all',nextCursor=null,truncated=false,detailCache=new Map,activeTab='all';(()=>{try{const params=new URLSearchParams(location.search);const requested=params.get('theme')||params.get('skin');let saved='';try{saved=globalThis.localStorage?.getItem('leaf.traces.theme')||globalThis.localStorage?.getItem('leaf.theme')||''}catch{}const explicit=requested==='dark'||requested==='light'?requested:(saved==='dark'||saved==='light'?saved:'');const prefers=globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches;const root=document.documentElement;if(root)root.dataset.theme=explicit||(prefers?'dark':'light')}catch{}})();const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const pretty=v=>{if(v===undefined||v===null)return '本轮没有单独记录';if(typeof v==='string')return v;try{return JSON.stringify(v,null,2)}catch{return String(v)}};async function api(u){const r=await fetch(u);if(!r.ok)throw Error('HTTP '+r.status);return r.json()}function save(name,text,type){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([text],{type}));a.download=name;a.click()}function readUrlFilters(){const src=new URLSearchParams(typeof location==='object'&&location&&location.search?location.search:'');return {actorId:src.get('actorId')||src.get('actor')||'',issueId:src.get('issueId')||src.get('issue')||'',turnId:src.get('turnId')||src.get('turn')||'',messageId:src.get('messageId')||''}}function clearTurnFilters(u){u.searchParams.delete('turnId');u.searchParams.delete('turn');u.searchParams.delete('messageId')}function forwardParams(u){const f=readUrlFilters();if(f.actorId)u.searchParams.set('actorId',f.actorId);if(f.issueId)u.searchParams.set('issueId',f.issueId);if(f.turnId)u.searchParams.set('turnId',f.turnId);if(f.messageId)u.searchParams.set('messageId',f.messageId)}function getVisibleTurns(){if(activeFilter==='handoff')return turns.filter(t=>Boolean(t&&t.hasHandoff));if(activeFilter==='annotated')return turns.filter(t=>Number(t?.annotationCount||0)>0||(Array.isArray(t?.annotations)&&t.annotations.length>0));return turns}function sectionValue(r,key){if(key==='system'&&!r.systemPrompt&&r.inheritedSystemPrompt)return r.inheritedSystemPrompt;if(key==='memory'&&!r.memories?.block&&r.inheritedMemories)return r.inheritedMemories;if(r[key]!==undefined)return r[key];return key==='system'?r.systemPrompt:key==='memory'?r.memories:key==='handoff'?r.compactHandoff:key==='world'?r.worldSnapshot:key==='embed'?r.embeds:r.historyAndTools}function charsFor(r,key){const n=Number(r?.sizes?.[key]?.chars);return Number.isFinite(n)?n:0}function tokensFor(r,key){const n=Number(r?.sizes?.[key]?.estimatedTokens);return Number.isFinite(n)?n:Math.ceil(charsFor(r,key)/4)}function formatDate(ts){try{return new Date(Number(ts)).toLocaleString()}catch{return ''}}function triggerText(t){return t.triggerPreview||t.preview||t.headline||'这轮由工作台交接唤醒'}function drawSelectors(){const a=document.getElementById('actorSelect'),i=document.getElementById('issueSelect');if(a&&overview){const current=readUrlFilters().actorId;const actors=overview.actors||[];a.innerHTML='<option value="">全部角色</option>'+actors.map(x=>'<option value="'+esc(x.id)+'" '+(x.id===current?'selected':'')+'>'+esc(x.name||x.id)+(x.parentId?' ↳':'')+'</option>').join('');a.onchange=()=>{const u=new URL(location.href);u.searchParams.delete('actor');if(a.value)u.searchParams.set('actorId',a.value);else u.searchParams.delete('actorId');clearTurnFilters(u);location.href=u.toString()}}if(i&&overview){const current=readUrlFilters().issueId;i.innerHTML='<option value="">全部工单</option>'+(overview.issues||[]).map(x=>'<option value="'+esc(x.id)+'" '+(x.id===current?'selected':'')+'>'+esc(x.id+' · '+(x.title||''))+'</option>').join('');i.onchange=()=>{const u=new URL(location.href);u.searchParams.delete('issue');if(i.value)u.searchParams.set('issueId',i.value);else u.searchParams.delete('issueId');clearTurnFilters(u);location.href=u.toString()}}}function drawTurns(){const root=document.getElementById('turns'),meta=document.getElementById('turnMeta');if(!root)return;const visible=getVisibleTurns();if(meta)meta.textContent=visible.length+(visible.length!==turns.length?' / '+turns.length:'')+(truncated?' · 已截断':'');const listHtml=visible.map(t=>'<div class="turn '+(selected?.messageId===t.messageId?'active':'')+'" data-id="'+esc(t.messageId)+'"><b>'+esc(t.headline||t.preview||t.actorName||t.actorId)+'</b><p>'+esc(t.preview||triggerText(t))+'</p><small>'+esc(t.actorName||t.actorId)+' · '+esc(formatDate(t.createdAt))+'</small><span class="tag">'+esc((t.requestKinds||[]).join(' / ')||'request')+'</span>'+(t.hasHandoff?'<span class="tag">交接</span>':'')+(Number(t.annotationCount||0)>0?'<span class="tag">已标病灶</span>':'')+'</div>').join('');const moreHtml=(!INITIAL&&nextCursor)?'<div class="load-more"><button id="loadMore">加载更多</button></div>':'';root.innerHTML=(listHtml||'<div class="empty">暂无轨迹</div>')+moreHtml;root.querySelectorAll('.turn').forEach(x=>x.onclick=async()=>{const target=visible.find(t=>t.messageId===x.dataset.id);if(!target)return;try{await selectTurn(target)}catch{const d=document.getElementById('detail');if(d)d.innerHTML='<div class="empty">加载回合失败</div>'}});const more=document.getElementById('loadMore');if(more)more.onclick=async()=>{more.disabled=true;try{const u=new URL('/api/traces/overview',location.origin);forwardParams(u);u.searchParams.set('cursor',nextCursor);const page=await api(u);turns=turns.concat(page.turns||[]);nextCursor=page.nextCursor||null;drawTurns()}catch{more.disabled=false}}}async function selectTurn(t){if(!t)return;if(t.manifest){selected=t}else if(INITIAL){selected=t}else if(detailCache.has(t.messageId)){selected=detailCache.get(t.messageId)}else{const loaded=await api('/api/traces/turns/'+encodeURIComponent(t.messageId));detailCache.set(t.messageId,loaded);selected=loaded}activeTab='all';drawTurns();drawDetail()}async function selectAnchor(id){if(!id)return;const target=turns.find(t=>t.messageId===id);if(target){await selectTurn(target);return}if(INITIAL)return;if(detailCache.has(id)){await selectTurn(detailCache.get(id));return}const loaded=await api('/api/traces/turns/'+encodeURIComponent(id));detailCache.set(id,loaded);await selectTurn(loaded)}function renderSteps(req){const steps=Array.isArray(req.steps)?req.steps:[];if(!steps.length)return '<div class="muted">本轮没有记录工具步骤。</div>';return '<div class="steps">'+steps.map((s,n)=>{const isTool=s.kind==='tool';const label=isTool?(s.toolName||'工具'):'思考';const detail=isTool?([s.input!==undefined?'输入：'+pretty(s.input):'',s.output!==undefined?'输出：'+pretty(s.output):''].filter(Boolean).join('\\n\\n')||'工具已执行'):(s.text||'思考片段已记录');const status=s.status||((s.exitCode!==undefined)?'exit '+s.exitCode:'');return '<div class="step"><span class="step-no">'+String(n+1).padStart(2,'0')+'</span><span class="step-kind">'+esc(label)+'</span><p>'+esc(detail)+'</p><small>'+esc(status)+'</small></div>'}).join('')+'</div>'}function memoryMarkup(value){const memories=value&&typeof value==='object'?value:{};const included=Array.isArray(memories.included)?memories.included:[];const excluded=Array.isArray(memories.excluded)?memories.excluded:[];const rows=included.map(pin=>'<tr><td class="scope-ok">命中</td><td>'+esc(pin.id||'')+'</td><td>'+esc(pin.topic||'')+'</td><td>'+esc(pin.chars??'')+'</td><td>已纳入</td></tr>').concat(excluded.map(pin=>'<tr><td class="scope-no">排除</td><td>'+esc(pin.id||'')+'</td><td>'+esc(pin.topic||'')+'</td><td>—</td><td>'+esc(pin.reason||'未纳入')+'</td></tr>')).join('');const table=rows?'<table class="scope-table"><thead><tr><th>状态</th><th>笔记 ID</th><th>主题</th><th>字符</th><th>原因</th></tr></thead><tbody>'+rows+'</tbody></table>':'';const block=typeof memories.block==='string'?memories.block:'本轮没有单独记录';return table+'<div class="content">'+esc(block)+'</div>'}function sectionBody(req,key){const value=sectionValue(req,key);return key==='memory'&&value&&typeof value==='object'?memoryMarkup(value):'<div class="content">'+esc(pretty(value))+'</div>'}function sectionCaption(req,key){const actualChars=charsFor(req,key),actualTokens=tokensFor(req,key),inheritedChars=Number(req?.inheritedSizes?.[key]?.chars||0),inheritedTokens=Number(req?.inheritedSizes?.[key]?.estimatedTokens||0);if((key==='system'||key==='memory')&&actualChars===0&&inheritedChars>0)return '沿用首轮 '+inheritedChars+' 字符 · '+inheritedTokens+' tokens（本轮增量 0）';return actualChars+' 字符 · '+actualTokens+' tokens'}function renderRequest(req,n){const labels=[['system','系统提示词'],['memory','置顶记忆'],['handoff','压缩交接'],['world','外部状态 &lt;world&gt;'],['embed','引用展开 ![[…]]'],['history','本轮输入与工具历史']];const visibleLabels=activeTab==='input'?labels.filter(([key])=>key==='embed'||key==='history'):activeTab==='scope'?labels.filter(([key])=>key==='system'||key==='memory'):activeTab==='world'?labels.filter(([key])=>key==='handoff'||key==='world'):activeTab==='steps'?[]:labels;const cards=visibleLabels.map(([key,label])=>'<div class="section-card"><h4>'+label+' <span class="muted">'+sectionCaption(req,key)+'</span></h4>'+sectionBody(req,key)+'</div>').join('');const response=(activeTab==='all'||activeTab==='input')&&req.response?'<div class="section-card"><h4>模型最终输出</h4><div class="quote">'+esc(req.response)+'</div></div>':'';return '<div class="reading"><h3>请求 '+(n+1)+' · '+esc(req.mode||'api')+' · '+esc(req.kind||'main')+'</h3>'+cards+response+'</div>'}function drawDetail(){const d=document.getElementById('detail');if(!d)return;if(!selected){d.innerHTML='<div class="empty">选择一个回合查看真实提示词栈</div>';return}const reqs=selected.manifest?.requests||[];const first=reqs[0]||{};const keys=['system','memory','handoff','world','embed','history'];const names=['系统提示词','置顶记忆','压缩交接','外部状态 <world>','引用展开 ![[…]]','本轮输入与工具历史'];const bars=keys.map((k,n)=>'<button class="segment" data-key="'+k+'" style="flex:'+Math.max(1,charsFor(first,k))+'" title="'+names[n]+'"></button>').join('');const legend=keys.map((k,n)=>'<div class="water-item"><i style="background:'+['#527b72','#86b8a5','#b39b67','#8f978d','#bc7658','#c39d52'][n]+'"></i><b>'+names[n]+'</b><small>'+sectionCaption(first,k)+'</small></div>').join('');const inherited=first.inheritedSystemPrompt||first.inheritedMemories;const inheritNote=inherited?'<div class="callout">本轮为 CLI 会话续跑，系统提示词与置顶记忆沿用自同会话首轮（未在本轮增量重发） <button data-anchor="'+esc(first.inheritedFrom?.messageId||'')+'">查看会话首轮</button></div>':'';const anns=selected.annotations||[];const annHtml=(activeTab==='all'||activeTab==='input')&&anns.length?'<div class="reading"><h3>诊断标注</h3>'+anns.map(a=>'<div class="annotation"><b>'+esc(a.tag||'病灶')+' · '+esc(a.severity||'info')+'</b><br>'+esc(a.summary||'')+'<div class="muted">证据：'+esc((a.evidence_refs||[]).join(', '))+'</div></div>').join('')+'</div>':'';const stepHtml=reqs.map(renderSteps).join('');const currentIndex=turns.findIndex(t=>t.messageId===selected.messageId);const previous=currentIndex>=0?turns[currentIndex+1]:undefined;const previousRequest=previous?.manifest?.requests?.[0];const previousWorldChars=previousRequest?charsFor(previousRequest,'world'):Number(previous?.sizes?.world?.chars||0);const currentWorldChars=charsFor(first,'world');const compareHtml=activeTab==='world'&&previous?'<div class="section-card"><h4>相邻上一轮对照</h4><div class="muted">外部状态长度 '+previousWorldChars+' → '+currentWorldChars+' 字符 · '+(previous.headline===selected.headline?'标题未变':'标题已变')+'</div></div>':'';d.innerHTML='<div class="detail-top"><div class="node-eyebrow"><span class="status-chip">'+esc(selected.actorName||selected.actorId)+'</span><span>'+esc((selected.requestKinds||[]).join(' / ')||first.kind||'request')+'</span><span>'+esc(formatDate(selected.createdAt))+'</span></div><h2 class="trace-title">'+esc(selected.headline||selected.preview||'模型请求')+'</h2><p class="trace-sub">触发：'+esc(triggerText(selected))+' · '+esc(selected.requestCount||reqs.length)+' 个请求</p>'+inheritNote+'<div class="waterline"><div class="waterline-head"><b>单轮 Context 构成与体积分解</b><span>'+keys.reduce((sum,k)=>sum+charsFor(first,k),0)+' 字符 · '+keys.reduce((sum,k)=>sum+tokensFor(first,k),0)+' tokens</span></div><div class="segments">'+bars+'</div><div class="water-legend">'+legend+'</div>'+(inherited?'<p class="muted">本轮实发增量 '+keys.reduce((sum,k)=>sum+tokensFor(first,k),0)+' tokens（另沿用会话首轮前缀 '+((first.inheritedSizes?.system?.estimatedTokens||0)+(first.inheritedSizes?.memory?.estimatedTokens||0))+' tokens）</p>':'')+'</div></div><div class="tabs"><button class="tab" data-tab="all" aria-selected="'+(activeTab==='all')+'">全部六层原文</button><button class="tab" data-tab="input" aria-selected="'+(activeTab==='input')+'">本轮输入与产出</button><button class="tab" data-tab="scope" aria-selected="'+(activeTab==='scope')+'">提示词与记忆作用域</button><button class="tab" data-tab="world" aria-selected="'+(activeTab==='world')+'">状态快照与交接对比</button><button class="tab" data-tab="steps" aria-selected="'+(activeTab==='steps')+'">思考与工具步骤</button></div><div class="tabpane">'+compareHtml+reqs.map(renderRequest).join('')+(activeTab==='steps'?'<div class="reading"><h3>思考与工具步骤</h3>'+stepHtml+'</div>':'')+annHtml+'</div>';d.querySelectorAll('button[data-anchor]').forEach(btn=>{btn.onclick=async()=>{try{await selectAnchor(btn.getAttribute('data-anchor')||'')}catch{}}});d.querySelectorAll('button[data-tab]').forEach(btn=>{btn.onclick=()=>{activeTab=btn.getAttribute('data-tab')||'all';drawDetail()}});d.querySelectorAll('button[data-key]').forEach(btn=>{btn.onclick=()=>{const key=btn.getAttribute('data-key')||'';activeTab=key==='system'||key==='memory'?'scope':key==='handoff'||key==='world'?'world':key==='embed'||key==='history'?'input':'all';drawDetail()}})}
function bindFilters(){document.querySelectorAll('button[data-filter]').forEach(btn=>{btn.onclick=()=>{activeFilter=btn.dataset.filter||'all';document.querySelectorAll('button[data-filter]').forEach(b=>b.classList.toggle('active',b===btn));const visible=getVisibleTurns();if(selected&&!visible.some(t=>t.messageId===selected.messageId)){selected=null;drawDetail()}drawTurns()}})}function buildLocalAtif(list){return {schema_version:'ATIF-v1.8',agent:{name:'Leaf Agent',version:'1'},steps:list.flatMap((t,i)=>[...(t.manifest?.requests||[])].sort((a,b)=>(a.at||0)-(b.at||0)).map((r,j)=>{const tools=(r.steps||[]).filter(s=>s.kind==='tool');const calls=tools.map((s,k)=>({tool_call_id:s.callId||('tool-'+j+'-'+(k+1)),function_name:s.toolName||'tool',arguments:s.input}));const results=tools.map((s,k)=>({source_call_id:s.callId||('tool-'+j+'-'+(k+1)),content:s.output===undefined||s.output===null?'':typeof s.output==='string'?s.output:pretty(s.output),...(s.status||s.exitCode!==undefined?{extra:{...(s.status?{status:s.status}:{}),...(s.exitCode!==undefined?{exit_code:s.exitCode}:{})}}:{})}));return {step_id:i*1000+j+1,source:'agent',message:r.response??'',reasoning_content:(r.steps||[]).filter(s=>s.kind==='thinking').map(s=>s.text??'').join('\\n'),tool_calls:calls,observation:{results}}}))}}async function boot(){bindFilters();try{const f=readUrlFilters();if(INITIAL){overview=INITIAL.overview;turns=INITIAL.turns||[];truncated=Boolean(INITIAL.truncated);const x=document.getElementById('exportHtml');if(x)x.style.display='none'}else{const u=new URL('/api/traces/overview',location.origin);forwardParams(u);overview=await api(u);turns=overview.turns||[];nextCursor=overview.nextCursor||null}drawSelectors();drawTurns();const target=f.messageId||f.turnId;const hit=target?turns.find(t=>t.messageId===target||t.turnId===target):turns[0];if(target&&!hit)await selectAnchor(target);else if(hit)await selectTurn(hit)}catch{const root=document.getElementById('turns');if(root)root.innerHTML='<div class="empty">加载失败，请稍后重试</div>'}}const themeButton=document.getElementById('theme');if(themeButton)themeButton.onclick=()=>{const root=document.documentElement;if(!root)return;root.dataset.theme=root.dataset.theme==='dark'?'light':'dark';try{globalThis.localStorage?.setItem('leaf.traces.theme',root.dataset.theme)}catch{}};const htmlButton=document.getElementById('exportHtml');if(htmlButton)htmlButton.onclick=async()=>{if(INITIAL)return;const u=new URL('/api/traces/export',location.origin);forwardParams(u);u.searchParams.set('format','html');u.searchParams.set('profile','published');if(activeFilter==='handoff')u.searchParams.set('handoff','1');if(activeFilter==='annotated')u.searchParams.set('annotated','1');save('traces.html',await(await fetch(u)).text(),'text/html')};const atifButton=document.getElementById('exportAtif');if(atifButton)atifButton.onclick=async()=>{if(INITIAL){save('traces.atif.json',JSON.stringify(buildLocalAtif(getVisibleTurns()),null,2),'application/json');return}const u=new URL('/api/traces/export',location.origin);forwardParams(u);u.searchParams.set('format','atif');u.searchParams.set('profile','published');if(activeFilter==='handoff')u.searchParams.set('handoff','1');if(activeFilter==='annotated')u.searchParams.set('annotated','1');save('traces.atif.json',JSON.stringify(await api(u),null,2),'application/json')};boot()</script></body></html>`;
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
  const loadTurn = meta.loadTurn ?? ((header: TraceTurnHeader) => readTraceTurnOrUnavailable(ctx as RouteRequest['ctx'], header));
  const writer = createStreamWriteController(res);
  try {
    if (writer.aborted) return;
    const firstSlice = turns.slice(0, MAX_CAS_CONCURRENCY);
    const firstBatch = await mapWithConcurrency(
      firstSlice,
      MAX_CAS_CONCURRENCY,
      (t) => loadTurn(t),
      () => writer.aborted,
    );
    if (writer.aborted) return;

    const transform = (turn: TraceTurn) => {
      const scoped = meta.issueId
        ? { ...turn, annotations: turn.annotations.filter(a => inExportScope(a, meta.issueId)) }
        : turn;
      return profile ? publishedTurn(scoped) : scoped;
    };

    const loadBatch = async (start: number): Promise<Array<TraceTurn | undefined> | null> => {
      if (writer.aborted) return null;
      const batch = await mapWithConcurrency(
        turns.slice(start, start + MAX_CAS_CONCURRENCY),
        MAX_CAS_CONCURRENCY,
        (t) => loadTurn(t),
        () => writer.aborted,
      );
      return writer.aborted ? null : batch;
    };

    if (format === 'html') {
      const overview = traceOverview(ctx.store.db, [...turns]);
      const overviewPayload = profile ? scrubPublished(overview) : overview;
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
      const emitHtmlBatch = async (batch: Array<TraceTurn | undefined>): Promise<boolean> => {
        for (const turn of batch) {
          if (!turn || writer.aborted) return false;
          const prefix = written > 0 ? ',' : '';
          written += 1;
          if (!(await writer.write(prefix + escapeInlineJson(json(transform(turn)))))) {
            return false;
          }
        }
        return !writer.aborted;
      };
      if (!(await emitHtmlBatch(firstBatch))) return;
      for (let i = MAX_CAS_CONCURRENCY; i < turns.length; i += MAX_CAS_CONCURRENCY) {
        const batch = await loadBatch(i);
        if (!batch || !(await emitHtmlBatch(batch))) return;
      }
      await writer.end(']}' + HTML_SUFFIX);
      return;
    }

    if (format === 'atif') {
      res.statusCode = 200;
      res.setHeader?.('Content-Type', 'application/json; charset=utf-8');
      if (
        !(await writer.write(
          '{"schema_version":"ATIF-v1.8","agent":{"name":"Leaf Agent","version":"1"},"steps":[',
        ))
      ) {
        return;
      }
      let stepWritten = 0;
      let turnIndex = 0;
      const emitAtifBatch = async (batch: Array<TraceTurn | undefined>): Promise<boolean> => {
        for (const turn of batch) {
          if (!turn || writer.aborted) return false;
          const steps = turnAtifSteps(transform(turn), turnIndex++);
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
      for (let i = MAX_CAS_CONCURRENCY; i < turns.length; i += MAX_CAS_CONCURRENCY) {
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
    for (let i = MAX_CAS_CONCURRENCY; i < turns.length; i += MAX_CAS_CONCURRENCY) {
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
    turnId: q.get('turnId') || q.get('turn') || undefined,
    published: parseBoolParam(q.get('published')),
    handoffOnly: parseBoolParam(q.get('handoff')),
    annotatedOnly: parseBoolParam(q.get('annotated')),
    cursor: q.get('cursor') || undefined,
  };
  if (pathname === '/api/traces/overview' && method === 'GET') {
    const limit = parseBoundedLimit(q.get('limit'), DEFAULT_TRACE_TURN_LIMIT, MAX_TRACE_TURN_LIMIT);
    const page = listTraceTurnsPage(ctx.store.db, { ...filter, limit });
    sendJson(res, 200, {
      ...traceOverview(ctx.store.db, page.turns, {
        includeRecent: true,
        selectedActorId: filter.actorId,
        selectedIssueId: filter.issueId,
      }),
      turns: page.turns,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    });
    return true;
  }
  if (pathname === '/api/traces/annotations' && method === 'GET') {
    sendJson(res, 200, { annotations: listTraceAnnotations(ctx.store.db, filter) });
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
    sendJson(res, 201, await ctx.bridge.createTraceAnnotation(input));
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
    const headers = listTraceTurns(ctx.store.db, { messageId: decodeURIComponent(turnMatch[1]!), limit: 1 });
    if (!headers[0]) {
      sendError(res, 404, 'NOT_FOUND', 'Trace not found');
      return true;
    }
    sendJson(res, 200, await readTraceTurn(ctx.store.db, ctx.store.tracesDir, headers[0]!));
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
          readTraceTurn(ctx.store.db, ctx.store.tracesDir, t),
        )
      : page.turns;
    sendJson(res, 200, {
      ...traceOverview(ctx.store.db, page.turns, {
        includeRecent: true,
        selectedActorId: actorId,
      }),
      turns,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    });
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
    await streamTraceExport(r, exportHeaders(ctx, page.turns, filter.issueId), {
      issueId: filter.issueId,
      profile,
      format: q.get('format') || 'json',
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    });
    return true;
  }
  return false;
}

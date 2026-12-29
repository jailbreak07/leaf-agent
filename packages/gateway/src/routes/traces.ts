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
  type TraceAnnotationInput,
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

function scrubPublished(value: unknown): unknown {
  const redacted = redactSecretValue(value);
  const scrub = (entry: unknown, key = ''): unknown => {
    if (Array.isArray(entry)) return entry.map((item) => scrub(item, key));
    if (entry && typeof entry === 'object') {
      const out: Record<string, unknown> = {};
      for (const [childKey, child] of Object.entries(entry)) {
        if (/^(hostname|host|pid|ppid|process(?:Id|Path)|cwd|workDir)$/i.test(childKey)) continue;
        out[childKey] = scrub(child, childKey);
      }
      return out;
    }
    if (typeof entry !== 'string') return entry;
    if (/path|dir|file|cwd|work/i.test(key)) return '[path]';
    return entry
      .replace(/(?:[A-Za-z]:)?[\\/](?:[^\s"']+[\\/])*[^\s"']+/g, '[path]')
      .replace(/\b((?:https?|wss?):\/\/)([^/\s]+)/gi, '$1[host]');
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
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

async function writeChunk(res: RouteRequest['res'], chunk: string): Promise<void> {
  if (!chunk) return;
  const ok = res.write(chunk);
  if (ok === false && typeof res.once === 'function') {
    await new Promise<void>((resolve) => res.once('drain', resolve));
  }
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
  return turn.manifest.requests.map((req, j) => ({
    step_id: turnIndex * 1000 + j + 1,
    source: 'agent',
    message: req.response ?? '',
    reasoning_content: req.steps.filter((s) => s.kind === 'thinking').map((s) => s.text ?? '').join('\n'),
    tool_calls: req.steps
      .filter((s) => s.kind === 'tool')
      .map((s) => ({
        tool_call_id: s.callId ?? `tool-${j}`,
        function_name: s.toolName ?? 'tool',
        arguments: s.input,
      })),
    observation: { results: [] },
  }));
}

const HTML_PREFIX = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Context 与轨迹解剖台</title><style>
:root{color-scheme:light;--bg:#f3f0e9;--paper:#fbfaf7;--ink:#242827;--muted:#69716d;--line:#d7d1c7;--accent:#2f7568}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,"Noto Sans SC",sans-serif}body.dark{color-scheme:dark;--bg:#151919;--paper:#1d2422;--ink:#e6ece8;--muted:#a4afa9;--line:#3b4843;--accent:#72b5a3}.shell{max-width:1500px;margin:auto;padding:22px clamp(12px,3vw,42px)}header{display:flex;justify-content:space-between;gap:16px;align-items:start;padding-bottom:16px;border-bottom:1px solid var(--line)}h1{margin:4px 0;font-size:clamp(24px,3vw,40px)}.muted{color:var(--muted)}button{font:inherit;border:1px solid var(--line);background:var(--paper);color:inherit;border-radius:999px;padding:6px 10px;cursor:pointer}button.active{background:#e1eee9;color:#245c50}.toolbar{display:flex;gap:7px;flex-wrap:wrap;padding:14px 0}.layout{display:grid;grid-template-columns:minmax(230px,30%) 1fr;gap:14px}.panel{background:var(--paper);border:1px solid var(--line);border-radius:12px;min-width:0;overflow:hidden}.panel h2{font-size:14px;margin:0;padding:13px 15px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;align-items:center;gap:8px}.turn{padding:12px 14px;border-bottom:1px solid var(--line);cursor:pointer}.turn:hover,.turn.active{background:color-mix(in srgb,var(--accent) 12%,var(--paper))}.turn b{display:block}.load-more{padding:12px 14px;text-align:center}.detail{padding:16px}.water{display:flex;height:14px;gap:2px;margin:12px 0}.seg{height:100%;flex:1;border:0;border-radius:3px;background:var(--accent);opacity:.75}.block{border-top:1px solid var(--line);padding:13px 0}.block h3{margin:0 0 8px;font-size:14px}.content{white-space:pre-wrap;overflow-wrap:anywhere;background:color-mix(in srgb,var(--paper) 84%,var(--bg));border:1px solid var(--line);border-radius:8px;padding:10px;max-height:420px;overflow:auto;font:12px/1.6 ui-monospace,monospace}.memory{display:grid;grid-template-columns:1fr 1fr;gap:8px}.annotation{border:1px solid #d8b5a5;padding:8px 10px;background:#f5e2d8;color:#242827;border-radius:6px;margin:6px 0}.annotation .muted{color:#55453d}body.dark .annotation{border-color:#74483a;background:#32221d;color:#e6ece8}body.dark .annotation .muted{color:#c8b4ab}@media(max-width:700px){.layout{grid-template-columns:1fr}.memory{grid-template-columns:1fr}}
</style></head><body><main class="shell"><header><div><div class="muted">Context &amp; Trajectory X-Ray</div><h1>Context 与轨迹解剖台</h1><div class="muted">每一轮请求的完整 Context 分块与诊断标注</div></div><div><button id="theme">明暗切换</button></div></header><div class="toolbar"><button class="active" data-filter="all">全部回合</button><button data-filter="handoff">派单交接</button><button data-filter="annotated">仅看已标注</button><button id="exportHtml">导出脱敏静态页</button><button id="exportAtif">导出 ATIF 轨迹</button></div><div class="layout"><aside class="panel"><h2><span>回合</span><span id="turnMeta" class="muted"></span></h2><div id="turns"><div class="muted" style="padding:14px">加载中…</div></div></aside><section class="panel"><div id="detail" class="detail"><div class="muted">选择一个回合查看原文</div></div></section></div></main><script>const INITIAL=`;

const HTML_SUFFIX = `;let overview,turns=[],selected,activeFilter='all',nextCursor=null,truncated=false;const detailCache=new Map();const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));async function api(u){const r=await fetch(u);if(!r.ok)throw Error('HTTP '+r.status);return r.json()}function save(name,text,type){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([text],{type}));a.download=name;a.click()}function readUrlFilters(){const src=new URLSearchParams(typeof location==='object'&&location&&location.search?location.search:'');return {actorId:src.get('actorId')||src.get('actor')||'',issueId:src.get('issueId')||src.get('issue')||'',turnId:src.get('turnId')||src.get('turn')||'',messageId:src.get('messageId')||''}}function forwardParams(u){const f=readUrlFilters();if(f.actorId)u.searchParams.set('actorId',f.actorId);if(f.issueId)u.searchParams.set('issueId',f.issueId);if(f.turnId)u.searchParams.set('turnId',f.turnId);if(f.messageId)u.searchParams.set('messageId',f.messageId)}function getVisibleTurns(){if(activeFilter==='handoff')return turns.filter(t=>Boolean(t&&t.hasHandoff));if(activeFilter==='annotated')return turns.filter(t=>Number(t?.annotationCount||0)>0||(Array.isArray(t?.annotations)&&t.annotations.length>0));return turns}function formatSection(v){if(v===undefined||v===null)return 'null';return typeof v==='string'?v:JSON.stringify(v,null,2)}async function selectTurn(t){if(!t)return;if(t.manifest){selected=t}else if(INITIAL){selected=t}else if(detailCache.has(t.messageId)){selected=detailCache.get(t.messageId)}else{const loaded=await api('/api/traces/turns/'+encodeURIComponent(t.messageId));detailCache.set(t.messageId,loaded);selected=loaded}drawTurns();drawDetail()}function drawTurns(){const root=document.getElementById('turns');const meta=document.getElementById('turnMeta');const visible=getVisibleTurns();if(meta){meta.textContent=visible.length+(visible.length!==turns.length?' / '+turns.length:'')+(truncated?' (已截断)':'')}const listHtml=visible.map(t=>'<div class="turn '+(selected?.messageId===t.messageId?'active':'')+'" data-id="'+esc(t.messageId)+'"><b>'+esc(t.actorName||t.actorId)+'</b><span class="muted">'+esc(t.model)+' · '+esc(new Date(t.createdAt).toLocaleString())+'</span><br><span class="muted">'+t.requestCount+' 请求 · '+t.annotationCount+' 标注'+(t.hasHandoff?' · 含交接':'')+'</span></div>').join('');const moreHtml=(!INITIAL&&nextCursor)?'<div class="load-more"><button id="loadMore">加载更多</button></div>':'';root.innerHTML=(listHtml||'<div class="muted" style="padding:14px">暂无轨迹</div>')+moreHtml;root.querySelectorAll('.turn').forEach(x=>x.onclick=async()=>{const target=visible.find(t=>t.messageId===x.dataset.id);if(!target)return;try{await selectTurn(target)}catch(e){document.getElementById('detail').innerHTML='<div class="muted">加载回合失败</div>'}});const moreBtn=document.getElementById('loadMore');if(moreBtn){moreBtn.onclick=async()=>{moreBtn.disabled=true;try{const u=new URL('/api/traces/overview',location.origin);forwardParams(u);u.searchParams.set('cursor',nextCursor);const page=await api(u);turns=turns.concat(page.turns||[]);nextCursor=page.nextCursor||null;drawTurns()}catch(e){moreBtn.disabled=false}}}}function drawDetail(){const d=document.getElementById('detail');if(!selected){d.innerHTML='<div class="muted">选择一个回合查看原文</div>';return}const reqs=selected.manifest?.requests||[];const labels=[['systemPrompt','system','系统提示词'],['memories','memory','置顶记忆'],['compactHandoff','handoff','压缩交接'],['worldSnapshot','world','外部状态'],['embeds','embed','引用展开'],['historyAndTools','history','历史与工具']];const readField=(r,prop,legacy)=>r[prop]!==undefined?r[prop]:r[legacy];const details=(r)=>labels.map(([prop,sec,label])=>'<details><summary>'+label+'</summary><div class="content">'+esc(formatSection(readField(r,prop,sec)))+'</div></details>').join('');d.innerHTML='<h2>'+esc(selected.actorName||selected.actorId)+' · '+esc(selected.model)+'</h2><div class="water">'+labels.map(([_prop,sec,label])=>'<button class="seg" style="flex:'+(Math.max(1,Number(selected.sizes?.[sec]?.chars||1)))+'" title="'+label+'" data-key="'+sec+'"></button>').join('')+'</div>'+reqs.map((r,i)=>'<div class="block"><h3>请求 '+(i+1)+' · '+esc(r.mode)+' · '+esc(r.kind)+'</h3>'+details(r)+'<details><summary>步骤与完整思考</summary><div class="content">'+esc(JSON.stringify(r.steps||[],null,2))+'</div></details></div>').join('')+(selected.annotations?.length?'<div class="block"><h3>诊断标注</h3>'+selected.annotations.map(a=>'<div class="annotation"><b>'+esc(a.tag)+' · '+esc(a.severity)+'</b><br>'+esc(a.summary)+'<div class="muted">证据：'+esc((a.evidence_refs||[]).join(', '))+'</div></div>').join('')+'</div>':'')}function bindFilters(){document.querySelectorAll('button[data-filter]').forEach(btn=>{btn.onclick=()=>{activeFilter=btn.dataset.filter||'all';document.querySelectorAll('button[data-filter]').forEach(b=>b.classList.toggle('active',b===btn));const visible=getVisibleTurns();if(selected&&!visible.some(t=>t.messageId===selected.messageId)){selected=null;drawDetail()}drawTurns()}})}function buildLocalAtif(list){return {schema_version:'ATIF-v1.8',agent:{name:'Leaf Agent',version:'1'},steps:list.flatMap((t,i)=>(t.manifest?.requests||[]).map((r,j)=>({step_id:i*1000+j+1,source:'agent',message:r.response??'',reasoning_content:(r.steps||[]).filter(s=>s.kind==='thinking').map(s=>s.text??'').join('\\n'),tool_calls:(r.steps||[]).filter(s=>s.kind==='tool').map(s=>({tool_call_id:s.callId??('tool-'+j),function_name:s.toolName??'tool',arguments:s.input})),observation:{results:[]}})))}}async function boot(){bindFilters();try{const urlFilters=readUrlFilters();if(INITIAL){overview=INITIAL.overview;turns=INITIAL.turns||[];truncated=Boolean(INITIAL.truncated);const exportHtmlBtn=document.getElementById('exportHtml');if(exportHtmlBtn)exportHtmlBtn.style.display='none'}else{const u=new URL('/api/traces/overview',location.origin);forwardParams(u);overview=await api(u);turns=overview.turns||[];nextCursor=overview.nextCursor||null}drawTurns();const autoTarget=urlFilters.messageId||urlFilters.turnId;if(autoTarget){const hit=turns.find(t=>t.messageId===autoTarget||t.turnId===autoTarget)||turns[0];if(hit)await selectTurn(hit)}}catch(e){document.getElementById('turns').textContent='加载失败'}}document.getElementById('theme').onclick=()=>document.body.classList.toggle('dark');document.getElementById('exportHtml').onclick=async()=>{if(INITIAL)return;const u=new URL('/api/traces/export',location.origin);forwardParams(u);u.searchParams.set('format','html');u.searchParams.set('profile','published');if(activeFilter==='handoff')u.searchParams.set('handoff','1');if(activeFilter==='annotated')u.searchParams.set('annotated','1');save('traces.html',await (await fetch(u)).text(),'text/html')};document.getElementById('exportAtif').onclick=async()=>{if(INITIAL){save('traces.atif.json',JSON.stringify(buildLocalAtif(getVisibleTurns()),null,2),'application/json');return}const u=new URL('/api/traces/export',location.origin);forwardParams(u);u.searchParams.set('format','atif');u.searchParams.set('profile','published');if(activeFilter==='handoff')u.searchParams.set('handoff','1');if(activeFilter==='annotated')u.searchParams.set('annotated','1');save('traces.atif.json',JSON.stringify(await api(u),null,2),'application/json')};boot()</script></body></html>`;

function htmlDocument(data?: unknown): string {
  const initial = data === undefined ? 'null' : escapeInlineJson(json(data));
  return HTML_PREFIX + initial + HTML_SUFFIX;
}

async function streamTraceExport(
  r: RouteRequest,
  turns: readonly TraceTurnHeader[],
  meta: {
    profile: boolean;
    format: string;
    hasMore: boolean;
    nextCursor: string | null;
  },
): Promise<void> {
  const { ctx, res } = r;
  const { profile, format, hasMore, nextCursor } = meta;
  const firstSlice = turns.slice(0, MAX_CAS_CONCURRENCY);
  const firstBatch = await mapWithConcurrency(firstSlice, MAX_CAS_CONCURRENCY, (t) =>
    readTraceTurnOrUnavailable(ctx, t),
  );

  const transform = (turn: TraceTurn) => (profile ? publishedTurn(turn) : turn);

  if (format === 'html') {
    const overview = traceOverview(ctx.store.db, [...turns], true);
    const overviewPayload = profile ? scrubPublished(overview) : overview;
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'",
    );
    await writeChunk(
      res,
      HTML_PREFIX
        + '{"overview":'
        + escapeInlineJson(json(overviewPayload))
        + ',"truncated":'
        + (hasMore ? 'true' : 'false')
        + ',"nextCursor":'
        + escapeInlineJson(json(nextCursor))
        + ',"turns":[',
    );
    let written = 0;
    const emitBatch = async (batch: TraceTurn[]) => {
      for (const turn of batch) {
        const prefix = written > 0 ? ',' : '';
        written += 1;
        await writeChunk(res, prefix + escapeInlineJson(json(transform(turn))));
      }
    };
    await emitBatch(firstBatch);
    for (let i = MAX_CAS_CONCURRENCY; i < turns.length; i += MAX_CAS_CONCURRENCY) {
      const batch = await mapWithConcurrency(
        turns.slice(i, i + MAX_CAS_CONCURRENCY),
        MAX_CAS_CONCURRENCY,
        (t) => readTraceTurnOrUnavailable(ctx, t),
      );
      await emitBatch(batch);
    }
    await writeChunk(res, ']}' + HTML_SUFFIX);
    res.end();
    return;
  }

  if (format === 'atif') {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    await writeChunk(
      res,
      '{"schema_version":"ATIF-v1.8","agent":{"name":"Leaf Agent","version":"1"},"steps":[',
    );
    let stepWritten = 0;
    let turnIndex = 0;
    const emitBatch = async (batch: TraceTurn[]) => {
      for (const turn of batch) {
        const steps = turnAtifSteps(transform(turn), turnIndex++);
        for (const step of steps) {
          const prefix = stepWritten > 0 ? ',' : '';
          stepWritten += 1;
          await writeChunk(res, prefix + json(step));
        }
      }
    };
    await emitBatch(firstBatch);
    for (let i = MAX_CAS_CONCURRENCY; i < turns.length; i += MAX_CAS_CONCURRENCY) {
      const batch = await mapWithConcurrency(
        turns.slice(i, i + MAX_CAS_CONCURRENCY),
        MAX_CAS_CONCURRENCY,
        (t) => readTraceTurnOrUnavailable(ctx, t),
      );
      await emitBatch(batch);
    }
    await writeChunk(res, ']}');
    res.end();
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  await writeChunk(
    res,
    '{"truncated":'
      + (hasMore ? 'true' : 'false')
      + ',"nextCursor":'
      + json(nextCursor)
      + ',"turns":[',
  );
  let written = 0;
  const emitBatch = async (batch: TraceTurn[]) => {
    for (const turn of batch) {
      const prefix = written > 0 ? ',' : '';
      written += 1;
      await writeChunk(res, prefix + json(transform(turn)));
    }
  };
  await emitBatch(firstBatch);
  for (let i = MAX_CAS_CONCURRENCY; i < turns.length; i += MAX_CAS_CONCURRENCY) {
    const batch = await mapWithConcurrency(
      turns.slice(i, i + MAX_CAS_CONCURRENCY),
      MAX_CAS_CONCURRENCY,
      (t) => readTraceTurnOrUnavailable(ctx, t),
    );
    await emitBatch(batch);
  }
  await writeChunk(res, ']}');
  res.end();
}

export async function handleTraces(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, pathname, url } = r;
  if (pathname !== '/traces' && !pathname.startsWith('/traces/') && !pathname.startsWith('/api/traces/')) return false;
  if (pathname === '/traces' && method === 'GET') {
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'");
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(htmlDocument());
    return true;
  }
  if (!pathname.startsWith('/api/traces/')) return false;
  const owner = admitAuth(ctx, req, res, method === 'GET' ? 'read' : 'owner');
  if (!owner) return true;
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
      ...traceOverview(ctx.store.db, page.turns, true),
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
    const wantsFull = parseBoolParam(q.get('full')) || q.get('summary') === '0';
    const limit = wantsFull
      ? parseBoundedLimit(q.get('limit'), DEFAULT_ACTOR_FULL_LIMIT, MAX_ACTOR_FULL_LIMIT)
      : parseBoundedLimit(q.get('limit'), DEFAULT_TRACE_TURN_LIMIT, MAX_TRACE_TURN_LIMIT);
    const page = listTraceTurnsPage(ctx.store.db, {
      actorId: decodeURIComponent(actorMatch[1]!),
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
      ...traceOverview(ctx.store.db, page.turns, true),
      turns,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    });
    return true;
  }
  if (pathname === '/api/traces/export' && method === 'GET') {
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
    await streamTraceExport(r, page.turns, {
      profile,
      format: q.get('format') || 'json',
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    });
    return true;
  }
  return false;
}

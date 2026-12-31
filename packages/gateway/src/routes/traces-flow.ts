import { traceNativeScript } from './traces-native.ts';

// The live page and the standalone HTML export run the same dependency-free viewer.
export const traceFlowStyles = String.raw`
.shell{padding-top:14px}
.mast{align-items:center;padding-bottom:0;border:0}
.mast>div:first-child,.top-actions{display:flex;align-items:center;gap:12px;margin:0}
.back{padding-right:12px;border-right:1px solid var(--edge)}
h1{margin:0;font-size:19px;letter-spacing:0}
.toolbar{padding:12px 0;font-size:13px}
aside.panel{position:sticky;top:12px}
.tree{max-height:calc(100vh - 185px)}
.turn b,.turn .turn-preview{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;line-height:1.56;font-size:13px}
.turn b span,.turn-preview span,.flow-role{font:600 12px/1.6 ui-monospace,monospace;color:var(--accent);margin-right:9px}
.turn small{font-size:11px;line-height:1.5;overflow-wrap:anywhere}
.detail-top{padding:14px 20px 4px}
.node-eyebrow{overflow-wrap:anywhere}
.annotation-tools{margin:0 0 0 auto}
.annotation-form{width:100%}
.metrics{font-size:12px;color:var(--muted)}
.metrics summary{padding:6px 0}
summary{cursor:pointer;overflow-wrap:anywhere}
summary:hover{color:var(--accent)}
.water-scopes{margin:6px 0;flex-wrap:nowrap;overflow:auto}
.water-scopes button{flex:none}
.tabs{padding:6px 18px 12px;border-bottom:1px solid var(--rule)}
.tab{border:0;border-radius:6px;padding:6px 9px;font-size:13px}
.tabpane{padding:0 20px 20px}
.trace-flow{padding-top:10px;overflow-wrap:anywhere}
.trace-flow summary,.flow-note{font-size:13px;color:var(--muted);padding:6px 0}
.trace-flow .flow-text,.flow-step p,.flow-part pre,.raw-request pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.trace-flow .flow-text,.flow-step p{font-size:14px;line-height:1.7}
.trace-flow .flow-fold>.flow-text,.flow-part pre,.raw-request pre{font:13px/1.65 ui-monospace,monospace}
.flow-fold>.flow-text,.raw-request pre{padding:10px 12px;background:var(--well);border-radius:7px}
.flow-part .flow-fold[open]>.flow-text{max-height:420px;overflow:auto}
.flow-text details+details{margin-top:3px}
.flow-input,.flow-output{border-radius:10px;background:var(--bubble);padding:14px 16px;margin:12px 0}
.flow-input{background:var(--well);border:1px solid var(--edge)}
.trace-flow h3,.flow-output h3{font-size:17px;letter-spacing:-.02em;line-height:1.25;margin:0;color:var(--strong)}
.trace-flow h3 small,.flow-output h3 small{font-weight:500;color:var(--muted);font-size:12px;margin-left:6px}
.flow-message{margin-top:9px}
.flow-message header,.flow-step header{display:flex;align-items:baseline;gap:6px;font-size:12px;color:var(--muted);margin-bottom:4px;flex-wrap:wrap}
.flow-message .flow-role,.flow-step .flow-role{margin:0}
.flow-message[data-role="user"] .flow-role{color:var(--warn)}
html[data-theme="dark"] .flow-message[data-role="user"] .flow-role{color:#e6c48b}
.envelope{color:var(--muted);font:12px ui-monospace,monospace}
.jump{float:right;padding:6px;color:var(--accent);font-size:12px;border:0;border-radius:6px;background:transparent}
.flow-output,.flow-input{scroll-margin:16px;clear:both}
.flow-input h3,.flow-output h3{display:flex;align-items:baseline;gap:8px}
.flow-input h3 .jump,.flow-output h3 .jump{margin-left:auto;float:none}
.flow-execution{padding:8px 4px 0}
.flow-step{padding:13px 0}
.flow-step+.flow-step,.request-label{border-top:1px solid var(--rule)}
.flow-step header b{font-size:13px;color:var(--strong)}
.flow-step header small{margin-left:auto;font:12px ui-monospace,monospace}
.flow-no{font:12px ui-monospace,monospace;margin-right:4px}
.flow-part{display:grid;grid-template-columns:36px minmax(0,1fr);align-items:start;gap:6px;margin-top:5px}
.flow-part small{font-size:12px;padding-top:7px;color:var(--muted)}
.flow-part pre{border-radius:6px;background:var(--well);padding:6px 10px}
.request-label{font-size:13px;font-weight:600;margin:10px 0;padding:12px 0 0;color:var(--muted)}
.request-label:first-child{border:0;margin-top:0;padding:0}
.flow-input{background:transparent;border:0;padding:0}
.flow-input>h3{flex-wrap:wrap;gap:4px 8px;padding:4px 0 10px;border-bottom:1px solid var(--rule)}
.flow-input h3 .jump+.jump{margin-left:0}
.flow-input .flow-fold{margin:5px 0}
.flow-input .flow-message{margin:12px 0}
.flow-input .flow-step{padding:8px 0}
.flow-input .flow-step header{align-items:baseline}
.flow-input .flow-message[data-role="user"]{padding:9px 12px;background:var(--well);border-radius:7px}
.selected-reply{scroll-margin:74px}
.selected-reply .flow-role,.selected-reply header{color:var(--accent);font-weight:600}
.history-round{border-top:1px solid var(--rule);margin:10px 0 2px;padding:9px 0 2px;color:var(--muted);font:11px/1.5 ui-monospace,monospace}
.history-round:first-child{border-top:0;margin-top:0;padding-top:0}
@media(max-width:900px){
  aside.panel{position:static;grid-row:2}
  .tree{max-height:50vh}
  .layout{gap:10px}
}
@media(max-width:620px){
  .shell{padding:10px}
  .mast{display:flex;gap:8px;flex-wrap:wrap}
  .top-meta{margin:0}
  .top-actions{gap:6px}
  .toolbar{gap:5px;padding:8px 0;font-size:12px}
  .pill,.top-action{padding:5px 8px}
  .select-wrap{width:calc(50% - 3px)}
  .select-wrap select{padding:6px}
  .tabpane{padding:0 12px 12px}
  .detail-top{padding:10px 12px 0}
  .tabs{flex-wrap:wrap;padding:5px 10px 9px;gap:2px 5px}
  .tab{flex:none;font-size:12px}
  .flow-input,.flow-output{padding:12px}
  .flow-part{display:block}
  .annotation-form{grid-template-columns:1fr}
  .node-eyebrow{gap:5px}
  .node-eyebrow>span:nth-of-type(3){order:2}
  .flow-input{padding:0}
  .flow-input h3 .jump{font-size:12px;padding:4px}
  .annotation-tools .top-action{font-size:11px;padding:4px 6px}
}
`;

export const traceFlowScript = String.raw`
${traceNativeScript}
function detailPath(id){
  const params=new URLSearchParams();
  if(activeIssueId)params.set('issueId',activeIssueId);
  if(activeActorId)params.set('actorId',activeActorId);
  return '/api/traces/turns/'+encodeURIComponent(id)+(params.toString()?'?'+params:'');
}
function previousTurn(){
  if(!INITIAL&&selected.previousMessageId){
    return turns.find(t=>t.messageId===selected.previousMessageId)||{messageId:selected.previousMessageId};
  }
  return turns.filter(t=>(!activeIssueId||t.issueIds?.includes(activeIssueId))&&t.actorId===selected.actorId&&t.turnId!==selected.turnId&&t.createdAt<selected.createdAt)
    .sort((a,b)=>b.createdAt-a.createdAt)[0];
}
function effectiveSize(summary,key,unit){
  return Number(summary.sizes?.[key]?.[unit]||summary.inheritedSizes?.[key]?.[unit]||0);
}
function roleName(role){
  return '<span class="flow-role">'+esc(role)+'</span>';
}
function foldText(label,text){
  return '<details class="flow-fold"><summary>'+label+'</summary><div class="flow-text">'+esc(text)+'</div></details>';
}
function userBody(text){
  // Keep each embedded block at its original position. Never shorten the
  // actual user text to the one-line preview used in the sidebar.
  const blocks=/<(leaf-system-context|compact-handoff|world(?:-delta)?|memory(?:-delta)?|user-profile)\b[^>]*?(?:\/>|>[\s\S]*?<\/\1>)/gi;
  const content=s=>esc(s.replace(/^\n+|\n+$/g,''))
    .replace(/&lt;(\/?ch:(?:owner|parent|worker|external)\b.*?)&gt;/g,'<span class="envelope">&lt;$1&gt;</span>');
  let body='',cursor=0;
  for(const match of text.matchAll(blocks)){
    body+=content(text.slice(cursor,match.index)) + foldText(esc(match[1])+' · '+match[0].length+' 字符',match[0]);
    cursor=match.index+match[0].length;
  }
  return body+content(text.slice(cursor));
}
function flowMessage(message,label='',system=''){
  const role=message.role||'user';
  const source=typeof message.content==='string'?message.content:message.content==null?'':pretty(message.content);
  const text=role==='user'&&system?source.replace(system,''):source;
  const calls=(Array.isArray(message.toolCalls)?message.toolCalls:[]).map(call=>toolPart(call.tool||call.name||'tool',call.args??call.arguments)).join('');
  if(!text.trim()&&!calls)return '';
  const body=role==='user'?userBody(text):role==='tool'&&text.length>1200?foldText('展开全部 '+text.length+' 字符',text):esc(text);
  // Keep prior messages as complete bodies in reading order. A second
  // preview fold made long prompts look like the Input had been truncated.
  return '<article class="flow-message" data-role="'+esc(role)+'"><header>'+roleName(role)+
    esc(label||message.toolName||'')+'</header><div class="flow-text">'+body+'</div>'+calls+'</article>';
}
function toolPart(label,value){
  if(value===undefined)return '';
  // A command or stdout may span many lines. Preserve the fields and
  // the actual line breaks, including those inside structured tool results.
  const text=value&&typeof value==='object'&&!Array.isArray(value)
    ?Object.entries(value).map(([k,v])=>Object.keys(value).length===1&&k==='cmd'?pretty(v):k+': '+pretty(v)).join('\n')||'{}'
    :pretty(value);
  // Keep the complete value available without making a huge result push every
  // later Output far below the fold. Nothing is truncated from the trace.
  const content=text.length>1200?foldText('展开全部 '+text.length+' 字符',text):'<pre>'+esc(text)+'</pre>';
  return '<div class="flow-part"><small>'+esc(label)+'</small>'+content+'</div>';
}
function stepMarkup(step,index){
  const tool=step.kind==='tool';
  const status=[step.status,step.exitCode!=null?'exit '+step.exitCode:''].filter(Boolean).join(' · ');
  const body=tool?toolPart('输入',step.input)+toolPart('返回',step.output):'<p>'+esc(step.text||'')+'</p>';
  return '<article class="flow-step"><header><span class="flow-no">'+String(index+1).padStart(2,'0')+'</span>'+
    roleName(tool?'tool':'assistant')+'<b>'+esc(tool?step.toolName||'调用':'思考')+'</b><small>'+esc(status)+'</small></header>'+body+'</article>';
}
function promptMarkup(req,previous){
  const system=sectionValue(req,'system')||'';
  const memory=sectionValue(req,'memory')?.block||'';
  let out='';
  if(system&&(!previous||system!==sectionValue(previous,'system'))){
    out+=foldText(roleName('system')+(req.inheritedSystemPrompt?'沿用首轮':'系统提示词')+' · '+system.length+' 字符',system);
  }
  if(memory&&!system.includes(memory)&&(!previous||memory!==sectionValue(previous,'memory')?.block)){
    out+=foldText(roleName('system')+'置顶记忆',memory);
  }
  return out;
}
function requestMessages(req){return req.historyAndTools?.messages||[]}
function newMessages(req,previous){
  const current=requestMessages(req);
  if(!previous||req.mode!=='api'||previous.mode!=='api')return current;
  const prior=requestMessages(previous);
  let i=0;
  while(i<prior.length&&i<current.length&&JSON.stringify(prior[i])===JSON.stringify(current[i]))i++;
  if(i!==prior.length)return current.slice(i);
  // Assistant calls and their observations are already shown as steps.
  const calls=previous.steps.filter(step=>step.kind==='tool');
  const repeated=current[i];
  if(repeated?.role==='assistant'&&(repeated.content||'')===(previous.response||'')&&
    (repeated.toolCalls||[]).every(call=>call.callId&&calls.some(s=>s.callId===call.callId)))i++;
  while(current[i]?.role==='tool'&&current[i].toolCallId&&calls.some(s=>s.callId===current[i].toolCallId&&s.output!==undefined))i++;
  return current.slice(i);
}
function historyMarkup(req){
  if(req.mode!=='cli'||req.kind!=='resume')return '';
  const prior=sessionRequests();
  const system=sectionValue(req,'system')||'';
  const body=prior.map((row,i)=>{
    const inputs=requestMessages(row).map(m=>flowMessage(m,'',system)).join('');
    const steps=(row.steps||[]).map(stepMarkup).join('');
    const response=row.response?flowMessage({role:'assistant',content:row.response}):'';
    return '<div class="history-round">第 '+(i+1)+' 轮 · '+esc(formatDate(row.at))+'</div>'+inputs+steps+response;
  }).join('');
  const missing=selected.sessionIncomplete?'<p class="flow-note">部分前文未记录或不在当前导出范围内。</p>':'';
  return missing+body+(prior.length?'<div class="history-round">第 '+(prior.length+1)+' 轮 · '+esc(formatDate(req.at))+'</div>':'');
}
function inputMarkup(req,previous){
  const messages=newMessages(req,previous);
  const system=req.mode==='cli'?req.systemPrompt||'':'';
  let before=promptMarkup(req,previous);
  const tools=req.historyAndTools?.tools;
  if(tools?.length&&(!previous||JSON.stringify(tools)!==JSON.stringify(previous.historyAndTools?.tools))){
    before+=foldText(roleName('tools')+'工具定义 · '+tools.length+' 项',pretty(tools));
  }
  if(!previous)before+=historyMarkup(req);
  let input=messages.map(m=>flowMessage(m,'',system)).join('');
  const extra=[];
  for(const [name,text] of [['压缩交接',req.compactHandoff],['外部状态',req.worldSnapshot],
    ...(req.embeds||[]).map(e=>['引用展开',e.expanded||e.received||e.original])]){
    if(!text||requestMessages(req).some(m=>typeof m.content==='string'&&m.content.includes(text))||
      previous&&[previous.compactHandoff,previous.worldSnapshot].includes(text))continue;
    extra.push(foldText(esc(name),text));
  }
  if(extra.length)input+='<details class="flow-fold"><summary>另存的上下文片段</summary>'+extra.join('')+'</details>';
  return before+input;
}
function renderOutput(req,nativeOutput){
  // The inbox is authoritative even if the model only returned a closing line.
  const deliveries=activeReqIdx<0||selected.manifest.requests.length===1?selected.deliveries||[]:[];
  const seq=Number(activeMessageId.split(':').at(-1));
  const replies=deliveries.map(item=>{
    const channel=item.kind==='issue_say'?'ctx issue say':'ctx post';
    const target=item.kind==='issue_say'?'发到工单 '+(item.issueId||activeIssueId||'关联工单'):'发给用户';
    const label=(item.seq===seq?'所选回复 · ':'')+target+' · '+channel;
    const message=flowMessage({role:'assistant',content:item.text},label);
    return item.seq===seq?'<div class="selected-reply" data-selected-reply>'+message+'</div>':message;
  }).join('');
  const response=nativeOutput||req?.response;
  const model=response&&!deliveries.some(item=>item.text===response)
    ?flowMessage({role:'assistant',content:response},deliveries.length?'模型末尾返回 · 仅回合摘要':''):'';
  if(!req&&!replies)return '';
  return '<section class="flow-output" data-flow-output><h3>Output <small>'+(replies?'实际交付与回合摘要':'模型返回')+'</small>'+(req?'<button type="button" class="jump" data-jump="input">回到 Input ↑</button>':'')+'</h3>'+
    (replies+model||'<span class="flow-note">未记录文本回复</span>')+'</section>';
}
function nativeHost(reqs){
  return reqs.findLast(r=>r.mode==='cli'&&r.harness?.records?.length)||reqs.at(-1);
}
function renderFlow(reqs){
  const out=[];
  const last=reqs.at(-1);
  const cliHost=nativeHost(reqs);
  const native=cliHost?.mode==='cli'?nativeSlice(cliHost):null;
  const reading=native&&nativeInput(cliHost,native);
  const sources={'agy-full':'agy · transcript_full.jsonl',agy:'agy · transcript.jsonl',codex:'Codex · rollout',pi:'Pi · 会话 JSONL',claude:'Claude · 会话 JSONL'};
  const source=reading?(sources[native.source]||'会话 JSONL')+' · '+reading.round+' 轮'
    :last.mode==='api'?'模型请求':('按 Leaf 会话记录还原'+(native?.missing?' · 原生记录不连续':''));
  const start='<section class="flow-input" data-flow-input><h3>Input <small>'+esc(source)+'</small>'+
    '<button type="button" class="jump" data-expand>全部展开</button>'+
    '<button type="button" class="jump" data-jump="output">查看 Output ↓</button></h3>';
  if(activeTab!=='steps')out.push(start);
  let stepNumber=0;
  if(reading&&activeTab!=='steps'){
    out.push(reading.body);
  }else{
    for(const [index,req] of reqs.entries()){
      const n=activeReqIdx<0?index:activeReqIdx;
      const previous=reqs[index-1];
      if(reqs.length>1)out.push('<div class="request-label">请求 '+(n+1)+' · '+esc(req.model)+' · '+esc(req.kind)+'</div>');
      if(activeTab!=='steps')out.push(inputMarkup(req,previous));
      if(activeTab!=='input'&&req.steps.length){
        const call=deliveryCall(req.steps.map(s=>({role:'tool_call',content:s.input})),selectedDelivery());
        const steps=call<0?req.steps:req.steps.slice(0,call);
        if(steps.length)out.push('<section class="flow-execution" data-flow-execution><h3>执行 <small>'+steps.length+' 步</small></h3>'+
          steps.map(step=>stepMarkup(step,stepNumber++)).join('')+'</section>');
        if(call>=0)break;
      }
      if(activeTab!=='steps'&&index!==reqs.length-1&&req.response){
        out.push(flowMessage({role:'assistant',content:req.response},'本次返回'));
      }
    }
  }
  if(activeTab!=='steps'){
    out.push('</section>');
    if(activeTab!=='input')out.push(renderOutput(last,reading?.output));
  }else if(!stepNumber)out.unshift('<div class="empty">本轮没有记录执行步骤。</div>');
  if(native)out.push('<details class="raw-request" data-native><summary>原始会话 JSONL · '+native.records.length+
    ' 条 · 截至 '+esc(formatDate(native.cutoff))+'</summary><pre></pre></details>');
  for(const [index,req] of reqs.entries()){
    const n=activeReqIdx<0?index:activeReqIdx;
    out.push('<details class="raw-request" data-raw="'+n+'"><summary>'+(req.mode==='api'?'原始请求体':'Leaf 发送内容')+' · 请求 '+(n+1)+'</summary><pre></pre></details>');
  }
  return '<div class="trace-flow">'+out.join('')+'</div>';
}
function bindFlow(root,reqs){
  root.querySelectorAll('button[data-expand]').forEach(btn=>{
    btn.onclick=()=>{
      const open=btn.textContent==='全部展开';
      root.querySelectorAll('.flow-input details').forEach(el=>{el.open=open});
      btn.textContent=open?'收起长段':'全部展开';
    };
  });
  root.querySelectorAll('details[data-native]').forEach(el=>{
    el.ontoggle=()=>{
      const pre=el.querySelector('pre');
      if(el.open&&!pre.textContent){
        const scoped=activeReqIdx>=0&&reqs[activeReqIdx]?[reqs[activeReqIdx]]:reqs;
        const host=nativeHost(scoped);
        const slice=host?.mode==='cli'?nativeSlice(host):null;
        pre.textContent=(slice?.records||[]).map(record=>JSON.stringify(record)).join('\n');
      }
    };
  });
  root.querySelectorAll('button[data-jump]').forEach(btn=>{
    btn.onclick=()=>{
      const target=(btn.dataset.jump==='output'&&root.querySelector('[data-selected-reply]'))||root.querySelector('.flow-'+btn.dataset.jump)||root.querySelector('.trace-flow');
      if(target)target.scrollIntoView({block:'start'});
    };
  });
  root.querySelectorAll('details[data-raw]').forEach(el=>{
    el.ontoggle=()=>{
      const pre=el.querySelector('pre');
      if(el.open&&!pre.textContent){
        const req=reqs[Number(el.dataset.raw)];
        pre.textContent=pretty(req.historyAndTools?.payload??{systemPrompt:req.systemPrompt,...req.historyAndTools});
      }
    };
  });
}
`;

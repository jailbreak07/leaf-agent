// The same code runs in the owner viewer and the self-contained offline
// viewer. Raw records remain available separately from their reading order.
export const traceNativeScript = String.raw`
function sessionRequests(){
  const inline=new Map((selected.sessionHistory||[]).map(row=>[row.messageId,row]));
  const ids=selected.sessionMessageIds||[];
  if(!ids.length)return (selected.sessionHistory||[]).flatMap(row=>row.requests);
  const rows=ids.map(id=>inline.get(id)||(()=>{
    const source=turns.find(turn=>turn.messageId===id);
    return {requests:(source?.manifest?.requests||[]).filter(r=>r.mode==='cli')};
  })());
  return rows.flatMap(row=>row.requests);
}
function nativeSlice(req){
  const last=req.harness;
  if(!Array.isArray(last?.records)||!last.records.length)return null;
  const local=selected.manifest.requests;
  const history=[...sessionRequests(),...local.slice(0,local.indexOf(req)+1)];
  let start=last.end;
  const parts=[];
  for(let i=history.length-1;i>=0;i--){
    const part=history[i]?.harness;
    if(!part)continue;
    if(part.sessionId!==last.sessionId||part.source!==last.source||part.end!==start||!Array.isArray(part.records))break;
    parts.push(part.records);
    start=part.start;
    if(!start)break;
  }
  if(!parts.length)return null;
  return {source:last.source,cutoff:last.cutoff,records:parts.reverse().flat(),missing:start!==0};
}
function nativeEntries(slice){
  const source=slice.source;
  let raw=slice.records;
  // Pi records a tree. Only the ancestry of the selected leaf is input.
  if(source==='pi'){
    const nodes=new Map(raw.filter(x=>x.id).map(x=>[x.id,x]));
    const leaf=raw.findLast(x=>x.id&&'parentId' in x);
    if(leaf){
      const branch=new Set();
      for(let item=leaf;item&&!branch.has(item.id);item=nodes.get(item.parentId))branch.add(item.id);
      raw=raw.filter(x=>x.type==='session'||!x.id||branch.has(x.id));
    }
  }
  const rows=[];
  const add=(role,content,label='',id='',at=0)=>{
    if(content==null||content==='')return;
    rows.push({role,content,label,id,at});
  };
  function contentText(content){
    if(Array.isArray(content))return content.map(x=>typeof x==='string'?x:(x?.text??pretty(x))).join('\n');
    return typeof content==='string'?content:content?.text??pretty(content);
  }
  function message(role,content,label,id,at){
    if(role==='model')role='assistant';
    if(role==='toolResult'||role==='tool_result')role='tool';
    if(role==='tool'){add('tool',contentText(content),label||'tool_result',id,at);return}
    if(!Array.isArray(content)){add(role,contentText(content),label,id,at);return}
    const start=rows.length;
    for(const block of content){
      if(!block)continue;
      const type=block.type;
      if(type==='toolCall'||type==='tool_use'||type==='function_call'){
        add('tool_call',block.arguments??block.input??{},block.name,block.id||block.call_id,at);
      }else if(type==='tool_result'){
        add('tool',contentText(block.content),'tool_result',block.tool_use_id,at);
      }else if(type==='thinking'||type==='reasoning'){
        add('assistant',block.thinking??block.text??block.summary,'思考',id,at);
      }else if(type==='image'||type==='input_image'||type==='image_url'){
        add(role,'[image]','图片 · 见原始记录',id,at);
      }else add(role,contentText(block),label,id,at);
    }
    // A multipart user message may mix text and images with tool results.
    // Preserve the block order, with just one jump target per user message.
    if(role==='user'){
      let seen=false;
      for(let i=start;i<rows.length;i++){
        if(rows[i].role!=='user')continue;
        rows[i].continued=seen;
        seen=true;
      }
    }
  }
  function codexItem(item,at){
    const id=item.call_id||item.id;
    if(item.type==='message')message(item.role,item.content,item.phase,id,at);
    else if(item.type==='function_call'||item.type==='custom_tool_call'){
      add('tool_call',item.arguments??item.input,item.name,id,at);
    }else if(item.type==='function_call_output'||item.type==='custom_tool_call_output'){
      add('tool',item.output,'tool_result',id,at);
    }else if(item.type==='reasoning'){
      add('assistant',contentText(item.summary?.length?item.summary:item.content??[]),'思考',id,at);
    }else add(item.role||'assistant',item,item.type,id,at);
  }
  const reset=()=>{
    const prefix=rows.filter(r=>r.role==='system'||r.role==='tools');
    rows.length=0;
    rows.push(...prefix);
  };
  for(const entry of raw){
    const t=entry.type;
    const at=entry.timestamp??entry.created_at??entry.createdAt;
    if(source==='codex'){
      const body=entry.payload||{};
      if(t==='session_meta'){
        const base=body.base_instructions??body.instructions;
        if(base)add('system',contentText(base),'Codex');
        if(body.dynamic_tools?.length)add('tools',body.dynamic_tools);
      }else if(t==='compacted'){
        reset();
        if(body.replacement_history?.length)body.replacement_history.forEach(item=>codexItem(item,at));
        else add('user',body.message,'压缩摘要','',at);
      }else if(t==='response_item')codexItem(body,at);
      // event_msg contains a second, UI-oriented copy of response_item.
      continue;
    }
    if(source==='claude'&&entry.isSidechain)continue;
    if(source==='pi'&&t==='compaction'){
      const index=rows.findIndex(r=>r.id===entry.firstKeptEntryId);
      const kept=index<0?[]:rows.slice(index);
      reset();
      add('user',entry.summary,'压缩摘要','',at);
      rows.push(...kept);
      continue;
    }
    if(entry.subtype==='compact_boundary'||t==='COMPACTION'||t==='CONVERSATION_SUMMARY')reset();
    if(entry.systemPrompt||entry.system_prompt)add('system',entry.systemPrompt||entry.system_prompt);
    if(entry.tools?.length)add('tools',entry.tools);
    const body=entry.message&&typeof entry.message==='object'?entry.message:entry;
    const role=body.role||entry.role;
    const id=entry.id||entry.uuid||body.toolCallId||entry.call_id;
    const text=body.content??body.text??body.parts??entry.message;
    if(role)message(role,text,body.toolName,id,at);
    else if(t==='USER_INPUT'||t==='user')message(/^SYSTEM/.test(entry.source)?'system':'user',text??entry.user_input,'',id,at);
    else if(t==='SYSTEM_MESSAGE'||t==='SYSTEM_PROMPT'||t==='SYSTEM'||t==='system'||t==='SYSTEM_INSTRUCTION')add('system',text,t==='SYSTEM_MESSAGE'?'系统消息':entry.subtype,id,at);
    else if(t==='TOOL_DEFINITIONS'||t==='TOOLS')add('tools',text);
    else if(t==='PLANNER_RESPONSE'||t==='AGENT_RESPONSE'||t==='assistant'){
      if(entry.thinking)add('assistant',entry.thinking,'思考',id,at);
      if(text)message('assistant',text,'',id,at);
    }else if(t==='TOOL_CALL'||t==='tool_call'){
      add('tool_call',entry.input??entry.arguments??text,entry.name||entry.tool_name,id,at);
    }else if(source==='agy-full'&&t==='GENERIC'){
      add('tool',entry.error?{content:text,error:entry.error}:text,'tool_result',id,at);
    }else if(/^TOOL_RESULT|^TOOL_OUTPUT|^tool_result/.test(t)){
      add('tool',entry.output??text,entry.tool_name||'tool_result',id,at);
    }else if(text)add(entry.source==='MODEL'?'assistant':'context',text,t,id,at);
    if(entry.media?.length)add(t==='GENERIC'?'tool':'context',entry.media,'媒体',id,at);
    const calls=entry.tool_calls||entry.toolCalls;
    for(const call of Array.isArray(calls)?calls:[]){
      if(!call)continue;
      add('tool_call',call.arguments??call.args??call.input??call.function?.arguments??{},call.name||call.function?.name,call.id??call.call_id,at);
    }
  }
  return rows;
}
function selectedDelivery(){
  const seq=Number(activeMessageId.split(':').at(-1));
  return (selected.deliveries||[]).find(x=>x.seq===seq);
}
function deliveryCall(rows,reply){
  if(!reply)return -1;
  const text=reply.text.trim();
  for(let i=rows.length-1;i>=0;i--){
    const row=rows[i];
    if(row.role!=='tool_call')continue;
    const input=pretty(row.content);
    const result=rows.find((item,j)=>j>i&&item.role==='tool'&&(row.id?row.id===item.id:j===i+1));
    if(result&&new RegExp('inboxSeq[=: ]+'+reply.seq+'(?![0-9])').test(pretty(result.content)))return i;
    if(text&&/\bctx\s+(?:post|issue\s+say)\b/.test(input)&&
      (input.includes(text)||input.includes(JSON.stringify(text).slice(1,-1))))return i;
  }
  return -1;
}
function nativeInput(slice){
  if(slice.missing)return null;
  const rows=nativeEntries(slice);
  const reply=selectedDelivery();
  const call=deliveryCall(rows,reply);
  const final=rows.at(-1);
  // A tool call which sent the selected inbox reply is itself the model's
  // output. Its result and any subsequent work belong after that reply.
  const end=call>=0?call:final?.role==='assistant'&&final.label!=='思考'?rows.length-1:rows.length;
  const input=rows.slice(0,end);
  let round=0;
  for(const row of input)if(row.role==='user'&&!row.continued)row.round=++round;
  if(!round)return null;
  const hasSystem=input.some(row=>row.role==='system'||row.role==='developer');
  return {input,round,hasSystem,output:call<0&&end<rows.length?final.content:null};
}
function nativeBody(req,input){
  const system=sectionValue(req,'system')||'';
  const includeLeaf=system&&!input.some(row=>row.role==='user'&&typeof row.content==='string'&&row.content.includes(system));
  const body=input.map(row=>{
    const role=row.role;
    const mark=row.round?roundMarker(row.round,row.at):'';
    if(role==='tools')return foldText(roleName('tools')+'工具定义 · '+(row.content.length||'')+' 项',pretty(row.content));
    if(role==='tool'||role==='tool_call'){
      return '<article class="flow-step" data-role="'+role+'"><header>'+roleName(role==='tool'?'tool_result':'tool_call')+
        '<b>'+esc(row.label==='tool_result'?'':row.label||'')+'</b></header>'+toolPart(role==='tool'?'返回':'输入',row.content)+'</article>';
    }
    if(role==='system'||role==='developer')return foldText(roleName(role)+esc(row.label||'系统提示词')+' · '+pretty(row.content).length+' 字符',pretty(row.content));
    return mark+flowMessage(row,row.label);
  }).join('');
  return (includeLeaf?promptMarkup(req):'')+body;
}
`;

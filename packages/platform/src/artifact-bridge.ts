export { artifactDraftTools, type DraftAnnotation, type DraftChoice, type DraftQuote, type DraftState } from "./artifact-draft.ts";

export const ARTIFACT_QUOTE_LIMIT = 16_000;
// The standalone host inlines this function after minification. Pass the
// limit explicitly so its serialized body has no module-local references.
export function formatArtifactQuote(sourceLabel: string, excerpt: string, limit: number): string {
  const cleanSource = sourceLabel.trim() || "交付物";
  let cleanExcerpt = excerpt.trim();
  if (cleanExcerpt.length > limit) cleanExcerpt = `${cleanExcerpt.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")}…（选区过长，后续内容已截断）`;
  return `关于交付物「${cleanSource}」中的这段内容：\n> ${cleanExcerpt.replace(/\r?\n/g, "\n> ")}\n`;
}

// Also inlined into the standalone host via toString(). Keep this function
// self-contained. Only the host supplies the endpoint and the issue scope.
export async function forwardPageState(
  url: string | null, message: Record<string, unknown>, credentials: "same-origin" | "include" | "omit" = "same-origin",
) {
  const { leaf, reqId, state, expectedRevision } = message;
  const write = leaf === "page-state:set";
  if ((!write && leaf !== "page-state:get") || typeof reqId !== "string" || !/^[\w:-]{1,128}$/.test(reqId)) return;
  const reply = { leaf: leaf + "-result", reqId };
  const failure = { ...reply, ok: false, ...(!write && { state: null, revision: 0 }) };
  if (!url) return failure;
  try {
    let body: string | undefined;
    if (write) {
      if (!state || typeof state !== "object" || Array.isArray(state)) return failure;
      if (expectedRevision !== undefined && (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision)
        || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER)) return failure;
      const json = JSON.stringify(state);
      if (json[0] !== "{" || new TextEncoder().encode(json).length > 32 * 1024) return failure;
      // Gateway accepts the next revision and rejects stale writes with 409.
      body = JSON.stringify({ state, revision: expectedRevision === undefined ? undefined : expectedRevision + 1 });
    }
    const response = await fetch(url, {
      method: write ? "PUT" : "GET", body, credentials, redirect: "error", cache: "no-store",
      headers: write ? { "Content-Type": "application/json" } : {},
    });
    const data = await response.json();
    if (write && response.status === 409) {
      return { ...reply, ok: false, conflict: true, revision: data.currentRevision, state: data.state };
    }
    if (!response.ok || data?.ok !== true) return failure;
    return { ...reply, ok: true, state: data.state ?? null, revision: data.revision ?? 0 };
  } catch { return failure; }
}

// Also inlined in the opaque HTML frame. Preserve the DOM, selection and focus
// when a hit spans inline markup or wraps inside a long paragraph.
export function revealArtifactMatch(root: HTMLElement, text: string) {
  const fold = (s: string) => s.toLowerCase().replace(/\s+/g, "");
  const query = fold(text);
  if (!query) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: { node: Text; start: number }[] = [];
  let body = "";
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.parentElement || n.parentElement.closest("script,style,template,noscript,textarea,[hidden],[aria-hidden=true]")) continue;
    const node = n as Text, part = fold(node.data);
    if (!part) continue;
    nodes.push({ node, start: body.length });
    body += part;
  }
  const point = (index: number, end: boolean): [Text, number] => {
    const { node, start } = nodes.findLast(n => n.start <= index)!;
    let pos = start, offset = 0;
    for (const ch of node.data) {
      pos += fold(ch).length;
      if (pos > index) return [node, offset + (end ? ch.length : 0)];
      offset += ch.length;
    }
    return [node, offset];
  };
  for (let i = body.indexOf(query); i >= 0; i = body.indexOf(query, i + query.length)) {
    const range = document.createRange();
    range.setStart(...point(i, false));
    range.setEnd(...point(i + query.length - 1, true));
    if (!range.getClientRects().length) continue;
    const first = range.startContainer.parentElement!;
    first.scrollIntoView({ block: "center", inline: "nearest" });
    const scroller = root === document.body ? document.scrollingElement : root;
    if (scroller) {
      const rect = range.getClientRects()[0]!;
      const top = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
      scroller.scrollTop += rect.top - top - (scroller.clientHeight - rect.height) / 2;
    }
    if (typeof Highlight !== "undefined" && CSS.highlights) {
      const hit = new Highlight(range);
      const style = document.createElement("style");
      style.textContent = "::highlight(leaf-hit){background:#ffd657a8;color:#312602}";
      document.head.append(style);
      CSS.highlights.set("leaf-hit", hit);
      setTimeout(() => {
        if (CSS.highlights.get("leaf-hit") === hit) CSS.highlights.delete("leaf-hit");
        style.remove();
      }, 4500);
    } else {
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      setTimeout(() => { if (selection?.rangeCount && selection.getRangeAt(0) === range) selection.removeAllRanges(); }, 4500);
    }
    return;
  }
}

// Shared with the opaque frame via toString(). Capture and restore positions
// in the same rendered text, excluding source markup, gutters and popup controls.
export function indexAnnotationText(root: HTMLElement) {
  const nodes: { node: Text; start: number; line?: number }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let text = "";
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const parent = n.parentElement;
    if (!n.nodeValue || parent?.closest("script,style,template,noscript,textarea,[hidden],[aria-hidden=true],.select-none,[data-leaf-sel-quote],[data-leaf-sel-annotation]")) continue;
    const line = Number(parent?.closest<HTMLElement>("[data-line-index]")?.dataset.lineIndex) || undefined;
    if (line && text && nodes.at(-1)?.line !== line) text += "\n";
    nodes.push({ node: n as Text, start: text.length, line });
    text += n.nodeValue;
  }

  const contextAt = (start: number, end: number) => ({
    beforeText: text.slice(Math.max(0, start - 80), start).replace(/\s+/g, " ").trim(),
    afterText: text.slice(end, end + 80).replace(/\s+/g, " ").trim(),
  });
  function context(range: Range) {
    const first = nodes.find(n => range.intersectsNode(n.node)), last = nodes.findLast(n => range.intersectsNode(n.node));
    if (!first || !last) return;
    const start = first.start + (range.startContainer === first.node ? range.startOffset : 0);
    const end = last.start + (range.endContainer === last.node ? range.endOffset : last.node.length);
    const selected = text.slice(start, end);
    return { ...contextAt(end - selected.trimStart().length, start + selected.trimEnd().length), lineStart: first.line, lineEnd: last.line };
  }

  function find({ quote, beforeText, afterText, lineStart }: { quote: string; beforeText?: string; afterText?: string; lineStart?: number }) {
    const line = lineStart ? nodes.find(n => n.line === lineStart) : undefined;
    if (!quote || (lineStart && !line)) return;
    const stop = line ? line.start + line.node.length : text.length;
    // Prefer both sides, but allow one side of the passage to change.
    let best = -1, bestScore = -1;
    for (let at = text.indexOf(quote, line?.start ?? 0); at >= 0 && at < stop; at = text.indexOf(quote, at + 1)) {
      if (!beforeText && !afterText) { best = at; break; }
      const around = contextAt(at, at + quote.length);
      const score = Number(beforeText ? around.beforeText.endsWith(beforeText) : !around.beforeText)
        + Number(afterText ? around.afterText.startsWith(afterText) : !around.afterText);
      if (score > bestScore) { bestScore = score; best = at; }
      if (score === 2) break;
    }
    if (best < 0) return;
    const end = best + quote.length;
    const first = nodes.findLast(n => n.start <= best), last = nodes.findLast(n => n.start < end);
    if (!first || !last) return;
    const range = document.createRange();
    range.setStart(first.node, best - first.start);
    range.setEnd(last.node, end - last.start);
    return range;
  }
  return { context, find };
}

/* Executed inside the sandboxed (opaque-origin) artifact document. */
export const BRIDGE_RUNTIME = `(function(){"use strict";
if(window.__leafArtifactBridge)return;window.__leafArtifactBridge=true;
var root=document.documentElement,st={key:null,cap:"",seq:0,pending:{},quote:true,hostTheme:false,rawItems:[],draftItems:[],draftSynced:false,draftListeners:[],annotationItems:[],annotationStyle:null,boundEls:{},itemTexts:{},lastClickEl:null,viewState:null,gestureAt:0},ro=null;
var sysDark=typeof window.matchMedia==="function"?window.matchMedia("(prefers-color-scheme: dark)"):null;
var NAME=/^--[a-z0-9-]{1,48}$/,BAD=/[;{}<>!\\\\]|\\/\\*|url\\s*\\(|expression\\s*\\(|@import/i,ITEM_ID=/^[\\w:.-]{1,128}$/;
var ISSUE_REF_ID=/^I\\d{1,12}$/,ISSUE_REF_RE=/\\[\\[\\s*(I\\d{1,12})(?:\\s*\\|\\s*([^\\[\\]\\r\\n]+?))?\\s*\\]\\]/g;
var BASE_DELIV_RE=/^(.*)\\/api\\/deliverables\\/([^\\/]+)\\/(\\d+)\\/page(?:\\/([^\\/]+))?(\\/?)$/;
var SCHEME_RE=/^[a-zA-Z][a-zA-Z0-9+.-]*:/,HTML_EXT_RE=/\\.html?$/i,ISSUE_PATH_RE=/^\\/issues?\\/(I\\d{1,12})\\/?$/;
var ROOT_PREFIX_RE=/^([A-Za-z0-9._-]{2,}:~\\/|~\\/|[A-Za-z0-9._-]{2,}:\\/|[A-Za-z]:\\/|\\/)(.*)$/;
var SKIP_REF={SCRIPT:1,STYLE:1,CODE:1,PRE:1,KBD:1,SAMP:1,TEXTAREA:1,INPUT:1,SELECT:1,OPTION:1,NOSCRIPT:1,TEMPLATE:1,TITLE:1,SVG:1,MATH:1,A:1,BUTTON:1};
var SKIP_TXT={SCRIPT:1,STYLE:1,NOSCRIPT:1,TEMPLATE:1,HEAD:1,IFRAME:1,OBJECT:1,EMBED:1,CANVAS:1};
var PARA_TXT={H1:1,H2:1,H3:1,H4:1,H5:1,H6:1,P:1,BLOCKQUOTE:1,PRE:1,TABLE:1,UL:1,OL:1,DL:1,SECTION:1,ARTICLE:1,HEADER:1,FOOTER:1,MAIN:1,ASIDE:1,NAV:1,FIGURE:1,DETAILS:1,HR:1};
var LINE_TXT={DIV:1,LI:1,TR:1,DT:1,DD:1,FIGCAPTION:1,SUMMARY:1,CAPTION:1,ADDRESS:1,FORM:1,FIELDSET:1};
var DISP_NONE=/(?:^|;)\\s*display\\s*:\\s*none\\b/i,MAX_COPY=2000001;
function readPlainText(table,range){
var out="",rowCell=false;
function brk(n){if(!out)return;var m=/\\n+$/.exec(out),t=m?m[0].length:0;if(t<n)out+=new Array(n-t+1).join("\\n");}
function txt(v,pre){if(!v)return;if(pre){out+=v.replace(/\\r\\n?/g,"\\n");return;}var c=v.replace(/[ \\t\\r\\n\\f\\u00a0]+/g," ");if(!out||/[ \\t\\n]$/.test(out))c=c.replace(/^ /,"");if(c)out+=c;}
function hiddenEl(el){
if(el.hasAttribute("hidden")||el.hasAttribute("data-leaf-sel-quote")||DISP_NONE.test(el.getAttribute("style")||""))return true;
try{var cs=window.getComputedStyle?window.getComputedStyle(el):null;if(cs&&(cs.display==="none"||cs.visibility==="hidden"||cs.visibility==="collapse"))return true;}catch(e){}
return false;
}
function walk(n,pre){
if(out.length>MAX_COPY)return;
if(n.nodeType===3){txt(n.nodeValue||"",pre);return;}
if(n.nodeType!==1)return;
var tag=String(n.tagName||"").toUpperCase();
if(SKIP_TXT[tag]||hiddenEl(n))return;
if(tag==="BR"){out+="\\n";return;}
if(tag==="HR"){brk(2);return;}
if(tag==="TEXTAREA"){txt(n.value!=null?String(n.value):(n.textContent||""),true);return;}
if(tag==="SELECT"){var opts=n.options||n.querySelectorAll("option"),vs=[];for(var i=0;i<opts.length;i++)if(opts[i].selected){var ot=(opts[i].textContent||"").trim();if(ot)vs.push(ot);}if(vs.length)txt(vs.join(", "),false);return;}
if(tag==="INPUT"){var it=String(n.type||n.getAttribute("type")||"text").toLowerCase();if(it==="hidden"||it==="password")return;txt(it==="checkbox"||it==="radio"?(n.checked?"[x] ":"[ ] "):String(n.value||""),false);return;}
if(tag==="SVG"){
Array.from(n.querySelectorAll("text,foreignObject")).forEach(function(label){brk(1);walk(label,false);brk(1);});return;}
if(tag==="TABLE"){
var rows=Array.from(n.rows||[]),lines=[],hasText=false;
rows.forEach(function(row){
if(hiddenEl(row)||hiddenEl(row.parentElement))return;
var cells=Array.from(row.cells).filter(function(cell){return !hiddenEl(cell);});
var header=!lines.length&&cells.some(function(cell){return cell.tagName==="TH";});
if(!cells.length||(range&&!header&&!range.intersectsNode(row)))return;
var vals=cells.map(function(cell){
var saved=out;out="";
for(var c=cell.firstChild;c;c=c.nextSibling)walk(c,false);
var value=out.trim().replace(/\\s+/g," ").replace(/\\|/g,"\\\\|");out=saved;return value;
});
if(vals.some(Boolean))hasText=true;
lines.push("| "+vals.join(" | ")+" |");
if(header)lines.push("| "+vals.map(function(){return "---";}).join(" | ")+" |");
});
if(hasText){brk(2);out+=lines.join("\\n");brk(2);}return;}
if(tag==="TR"){var prev=rowCell;rowCell=false;brk(1);for(var c=n.firstChild;c;c=c.nextSibling)walk(c,pre);brk(1);rowCell=prev;return;}
if(tag==="TD"||tag==="TH"){if(rowCell)out+="\\t";rowCell=true;for(var c=n.firstChild;c;c=c.nextSibling)walk(c,pre);return;}
if(tag==="DETAILS"&&!n.hasAttribute("open")){brk(2);for(var d=n.firstChild;d;d=d.nextSibling){if(d.nodeType===1&&String(d.tagName||"").toUpperCase()==="SUMMARY"){walk(d,pre);break;}}brk(2);return;}
var p=PARA_TXT[tag],l=LINE_TXT[tag];
if(p)brk(2);else if(l)brk(1);
for(var k=n.firstChild;k;k=k.nextSibling)walk(k,pre||tag==="PRE");
if(p)brk(2);else if(l)brk(1);
}
if(table||document.body)walk(table||document.body,false);
if(out.length>MAX_COPY)return out.slice(0,MAX_COPY);
var body=out.replace(/ +\\t/g,"\\t").replace(/ +\\n/g,"\\n").replace(/\\n{3,}/g,"\\n\\n").replace(/^[ \\n]+|[ \\n]+$/g,"");
return body.trim()||table?body:(document.title||"").trim();
}
function isEditable(el){
if(el.isContentEditable)return true;
if(typeof el.getAttribute!=="function")return false;
var ce=el.getAttribute("contenteditable");
return ce===""||String(ce||"").toLowerCase()==="true";
}
function linkifyNode(node){
if(!node)return false;
if(node.nodeType===1){
var tag=String(node.tagName||"").toUpperCase();
if(SKIP_REF[tag]||isEditable(node))return false;
var changed=false,c=node.firstChild;
while(c){var next=c.nextSibling;if(linkifyNode(c))changed=true;c=next;}
return changed;
}
if(node.nodeType!==3)return false;
var val=node.nodeValue;
if(!val||val.indexOf("[[")<0)return false;
ISSUE_REF_RE.lastIndex=0;
var m=ISSUE_REF_RE.exec(val);
if(!m)return false;
var frag=document.createDocumentFragment(),last=0;
while(m){
if(m.index>last)frag.appendChild(document.createTextNode(val.slice(last,m.index)));
var id=m[1],rawAlias=m[2]?m[2].trim():"";
var alias=rawAlias&&!/^\\d+$/.test(rawAlias)?rawAlias:"";
var a=document.createElement("a");
a.className="leaf-issue-ref";
a.setAttribute("href","#leaf-ref:"+id);
a.setAttribute("data-leaf-issue-ref",id);
a.setAttribute("title",alias?id+" · "+alias:"打开工单 "+id);
a.textContent=alias?id+" · "+alias:id;
frag.appendChild(a);
last=m.index+m[0].length;
m=ISSUE_REF_RE.exec(val);
}
if(last<val.length)frag.appendChild(document.createTextNode(val.slice(last)));
if(node.parentNode)node.parentNode.replaceChild(frag,node);
return true;
}
function linkifyRefs(){if(!st.nativeLinks&&document.body&&linkifyNode(document.body))scheduleReport();}
var systemTheme=null,tokenStyle=null,pendingPalette=null;
function syncSysTheme(){
if(st.hostTheme||(typeof root.getAttribute==="function"?root.getAttribute("data-theme"):"")!==systemTheme)return;
systemTheme=sysDark&&sysDark.matches?"dark":null;
if(systemTheme)root.setAttribute("data-theme",systemTheme);else root.removeAttribute?.("data-theme");
}
if(sysDark){var onSysTheme=function(){if(st.key)syncSysTheme();};if(typeof sysDark.addEventListener==="function")sysDark.addEventListener("change",onSysTheme);else if(typeof sysDark.addListener==="function")sysDark.addListener(onSysTheme);}
function applyHostOptions(d){
if(typeof d.readOnly==="boolean")st.readOnly=d.readOnly;
// Theme observers in retained documents may redraw canvases from layout.
// Defer only visual changes until the iframe has a box again.
if(typeof ResizeObserver==="function"&&!root.getClientRects().length){
pendingPalette={theme:d.theme,skin:d.skin,tokens:d.tokens};return;}
pendingPalette=null;
if(d.theme==="light"||d.theme==="dark"){
// A challenge may arrive after the author has already selected a theme.
var cur=typeof root.getAttribute==="function"?root.getAttribute("data-theme"):"";
var hostTheme=typeof root.getAttribute==="function"?root.getAttribute("data-leaf-host-theme"):"";
if(st.hostTheme!==d.theme&&(st.hostTheme||cur===systemTheme||cur===hostTheme))root.setAttribute("data-theme",d.theme);
st.hostTheme=d.theme;
}else syncSysTheme();
if(typeof d.skin==="string"&&/^[a-z0-9_-]{1,32}$/i.test(d.skin))root.setAttribute("data-skin",d.skin);
var t=d.tokens;if(!t||typeof t!=="object")return;
// Match the fallback dark selector's specificity within leaf-base. A local
// preview of the opposite theme must not inherit this palette.
var css="@layer leaf-base { :root"+(st.hostTheme?'[data-theme="'+st.hostTheme+'"] { color-scheme: '+st.hostTheme+';':" {");
for(var k in t){if(!Object.prototype.hasOwnProperty.call(t,k))continue;var v=t[k];
if(NAME.test(k)&&typeof v==="string"&&v.length<=400&&!BAD.test(v))css+=" "+k+": "+v+";";}
css+=" } }";
if(!tokenStyle){tokenStyle=document.createElement("style");tokenStyle.setAttribute("data-leaf-host-tokens","1");(document.head||root).appendChild(tokenStyle);}
if(tokenStyle.textContent!==css)tokenStyle.textContent=css;
}
function post(m){if(!st.key)return false;m.key=st.key;m.cap=st.cap;try{window.parent.postMessage(m,"*");return true;}catch(e){return false;}}
var earlyErrors=[];
function frameError(e){
var err=e.error||e.reason||{},m={type:"leaf:frame-error",name:text(err.name||"Error"),message:text(e.message||err.message||e.reason).slice(0,1000),source:text(e.filename).split(/[?#]/)[0],lineno:e.lineno||0};
if(st.key)post(m);else if(earlyErrors.length<5)earlyErrors.push(m);
}
window.addEventListener("error",frameError);
window.addEventListener("unhandledrejection",frameError);
function height(){var b=document.body;return Math.ceil(Math.max(root.scrollHeight,b?b.scrollHeight:0));}
var raf=0;
function report(){
if(st.restore>0){
var h=height(),vh=window.innerHeight||root.clientHeight||0,done=document.readyState==="complete";
var capTop=done&&h>0&&vh>0?Math.max(0,h-vh):st.restore,target=Math.min(st.restore,capTop);
try{window.scrollTo({top:target,behavior:"instant"});}catch(e){try{window.scrollTo(0,target);}catch(e2){}}
if(window.scrollY>=target-1&&(target>=st.restore||done)){var prev=st.restore;st.restore=0;if(st.track&&Math.abs(window.scrollY-prev)>=1)post({leaf:"scroll",top:Math.max(0,window.scrollY)});}
}
post({leaf:"resize",height:height()});}
function stopRestore(){st.restore=0;}
["wheel","touchstart","pointerdown","keydown"].forEach(function(name){window.addEventListener(name,stopRestore,true);});
function recordFrameGesture(ev){if(ev&&ev.isTrusted===true)st.gestureAt=Date.now();}
["pointerdown","touchstart","mousedown","click","keydown"].forEach(function(name){window.addEventListener(name,recordFrameGesture,true);});
function scheduleReport(){if(raf)return;if(typeof requestAnimationFrame==="function"){raf=requestAnimationFrame(function(){raf=0;report();});}else{report();}}
function watch(){if(ro||typeof ResizeObserver!=="function")return;
ro=new ResizeObserver(function(){if(pendingPalette)applyHostOptions(pendingPalette);scheduleReport();});ro.observe(root);}
function isConnected(){return !!st.key&&!st.readOnly;}
function request(m){return new Promise(function(resolve){
if(!isConnected()){resolve({ok:false,status:"rejected",error:"not_connected"});return;}
var id="lb-"+Date.now().toString(36)+"-"+(++st.seq);m.id=id;st.pending[id]=resolve;
if(!post(m)){delete st.pending[id];resolve({ok:false,status:"rejected",error:"post_failed"});}
});}
// Document scripts can run before the iframe load challenge. Queue until
// ready, and release both queued and in-flight requests on timeout.
var pageRequests=Object.create(null);
function pageRequest(m){return new Promise(function(resolve){
var id="ps-"+(++st.seq),read=m.leaf==="page-state:get",failure=read?{ok:false,state:null,revision:0}:{ok:false};
function finish(value){clearTimeout(timer);delete pageRequests[id];resolve(value);}
function send(){if(!post(m))finish(failure);}
var timer=setTimeout(function(){finish(failure);},5000);
m.reqId=id;pageRequests[id]={send:send,kind:m.leaf+"-result",finish:finish};
if(st.key)send();
});}
function text(v){return typeof v==="string"?v:String(v==null?"":v);}
var MAX=20000;
function gestureless(){var ua=navigator.userActivation;return !!(ua&&!ua.isActive);}
function recentGesture(){var g=st.gestureAt;return g>0&&!gestureless()&&Date.now()-g<=1500?g:0;}
function withGesture(m){var g=recentGesture();if(g)m.gestureAt=g;return m;}
var copies=Object.create(null);
function copyText(value){return new Promise(function(resolve){
var id="lb-copy-"+(++st.seq);
function finish(ok){clearTimeout(timer);delete copies[id];resolve(ok===true);}
var timer=setTimeout(finish,5000);
copies[id]=finish;
if(!post(withGesture({leaf:"copyText",piplus:"copyText",id:id,text:text(value)})))finish(false);
});}
function writeText(value){return copyText(value).then(function(ok){
if(!ok)throw new DOMException("Clipboard write denied","NotAllowedError");
});}
function itemKey(id,g){return (g?"g:"+g+"\\0":"i:")+id;}
function normChoiceText(v){return text(v).replace(/\\r\\n?/g,"\\n").replace(/[ \\t\\f\\u00a0]+/g," ").replace(/ *\\n */g,"\\n").trim();}
function domItemText(el){
if(!el||typeof el.getAttribute!=="function")return null;
if(el.hasAttribute("data-draft"))return normChoiceText(el.getAttribute("data-draft"));
if(el.hasAttribute("data-draft-text"))return normChoiceText(el.getAttribute("data-draft-text"));
return normChoiceText(el.textContent||"");
}
function itemMatchesEl(it,el,k){
if(typeof it.text!=="string")return true;
/* data-item is the stable identity for rich cards. Their visible text may also
   contain badges, descriptions, and timestamps, so never compare text when an
   explicit ID (and group, when present) is available. */
if(el&&typeof el.getAttribute==="function"&&el.hasAttribute("data-item")&&
   (el.hasAttribute("data-draft")||el.hasAttribute("data-draft-text")||el.children&&el.children.length>0)){
var explicitId=el.getAttribute("data-item")||"", explicitGroup=el.getAttribute("data-group")||"";
if(explicitId===it.id&&(!it.group||explicitGroup===it.group)){
var explicitText=el.getAttribute("data-draft")||el.getAttribute("data-draft-text")||"";
if(explicitText){st.itemTexts[k]=normChoiceText(explicitText);return st.itemTexts[k]===normChoiceText(it.text);}
st.itemTexts[k]=normChoiceText(it.text);return true;
}
}
var want=normChoiceText(it.text);
if(Object.prototype.hasOwnProperty.call(st.itemTexts,k))return st.itemTexts[k]===want;
var got=domItemText(el);
return got!==null&&got===want;
}
function normItems(raw){
var out=[],i,it,id,g,t,o;
if(!Array.isArray(raw))return out;
for(i=0;i<raw.length;i++){it=raw[i];if(!it||typeof it!=="object")continue;
id=typeof it.id==="string"?it.id:"";if(!ITEM_ID.test(id))continue;
g=typeof it.group==="string"&&ITEM_ID.test(it.group)?it.group:"";
t=typeof it.text==="string"?it.text:null;
o=g?{id:id,group:g}:{id:id};if(t!==null)o.text=t;
out.push(o);}
return out;
}
function copyItems(){var out=[],i,it;for(i=0;i<st.draftItems.length;i++){it=st.draftItems[i];out.push(it.group?{id:it.id,group:it.group}:{id:it.id});}return out;}
function findPressedTarget(el){
while(el&&el!==document&&el.nodeType===1){
if(el.hasAttribute("aria-pressed")||String(el.tagName||"").toUpperCase()==="BUTTON")return el;
el=el.parentNode;}
return null;
}
function choiceKey(v){
if(!v||ITEM_ID.test(v))return v;
return "u:"+Array.from(v,function(c){return c.codePointAt(0).toString(36);}).join(".");
}
function choiceInfo(el){
var parent=el.closest("[data-leaf-group]"),g=parent&&parent.getAttribute("data-leaf-group")||"",id=el.getAttribute("data-leaf-choice"),label=el.getAttribute("aria-label")||el.textContent.trim();
return {id:choiceKey(id),group:choiceKey(g),raw:g,label:label,value:el.getAttribute("data-leaf-draft")||label};
}
function syncDraftDom(){
var items=st.rawItems,exact={},byId={},groupedDom={},hasDom={},matchedKey={},i,j,it,k,els,el,eid,eg,on,bk,active=[];
for(i=0;i<items.length;i++){it=items[i];exact[itemKey(it.id,it.group||"")]=it;byId[it.id]=true;}
if(document.querySelectorAll){
els=document.querySelectorAll("[data-leaf-choice]");
for(i=0;i<els.length;i++){
el=els[i];if(!el.closest)continue;
var c=choiceInfo(el);k=itemKey(c.id,c.group);hasDom[k]=true;it=exact[k];
on=!!it&&(it.text==null||normChoiceText(it.text)===normChoiceText(c.value));
if(on)matchedKey[k]=true;
el.setAttribute("aria-pressed",String(on));
if(el.tagName!=="BUTTON"){el.setAttribute("role","button");el.tabIndex=0;}
}
els=document.querySelectorAll("[data-item][aria-pressed]");
for(i=0;i<els.length;i++){el=els[i];eid=el.getAttribute("data-item")||"";eg=el.getAttribute("data-group")||"";if(eid&&eg)groupedDom[itemKey(eid,eg)]=true;}
for(i=0;i<els.length;i++){el=els[i];eid=el.getAttribute("data-item")||"";eg=el.getAttribute("data-group")||"";if(!eid)continue;
on=false;
if(eg){k=itemKey(eid,eg);hasDom[k]=true;it=exact[k];if(it&&itemMatchesEl(it,el,k)){on=true;matchedKey[k]=true;}}
else{k=itemKey(eid,"");hasDom[k]=true;it=exact[k];if(it&&itemMatchesEl(it,el,k)){on=true;matchedKey[k]=true;}
else if(byId[eid]){for(j=0;j<items.length;j++){if(items[j].id===eid&&items[j].group){var gk=itemKey(eid,items[j].group);if(!groupedDom[gk]){hasDom[gk]=true;if(itemMatchesEl(items[j],el,gk)){on=true;matchedKey[gk]=true;break;}}}}}}
el.setAttribute("aria-pressed",on?"true":"false");}}
for(bk in st.boundEls){if(!Object.prototype.hasOwnProperty.call(st.boundEls,bk))continue;
el=st.boundEls[bk];if(el&&el.isConnected!==false&&el.hasAttribute("aria-pressed")){hasDom[bk]=true;it=exact[bk];on=!!(it&&itemMatchesEl(it,el,bk));if(on)matchedKey[bk]=true;el.setAttribute("aria-pressed",on?"true":"false");}}
for(i=0;i<items.length;i++){it=items[i];k=itemKey(it.id,it.group||"");if(!hasDom[k]||matchedKey[k])active.push(it);}
st.draftItems=active;
}
function notifyDraftListeners(){
var ls=st.draftListeners.slice(),snap=copyItems();
for(var i=0;i<ls.length;i++){try{ls[i](snap);}catch(e){}}
}
function applyDraftSync(raw){
st.rawItems=normItems(raw);st.draftSynced=true;
syncDraftDom();
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",function(){syncDraftDom();notifyDraftListeners();},{once:true});
notifyDraftListeners();
}
function isUiSyncedItem(id,g){
if(!st.draftSynced)return false;
if(st.draftListeners.length>0)return true;
if(document.querySelectorAll){
var els=document.querySelectorAll("[data-item][aria-pressed]");
for(var i=0;i<els.length;i++){var eid=els[i].getAttribute("data-item")||"",eg=els[i].getAttribute("data-group")||"";
if(eid===id&&(eg===g||(g&&!eg)))return true;}}
return false;
}
function draft(v,mode,x){var t=text(v);
if(gestureless())return Promise.resolve({ok:false,status:"rejected",error:"no_user_gesture"});
if(!t.trim())return Promise.resolve({ok:false,status:"rejected",error:"empty_text"});
if(t.length>MAX)return Promise.resolve({ok:false,status:"rejected",error:"too_long"});
if(mode==="toggle"&&x&&x.id!=null&&isConnected())st.itemTexts[itemKey(x.id,x.group||"")]=normChoiceText(t);
var m=withGesture({leaf:"draft",text:t,mode:mode});if(x){if(x.id!=null)m.itemId=x.id;if(x.group)m.group=x.group;if(x.quote)m.quote=true;if(x.synced)m.synced=true;}
return request(m);}
window.addEventListener("message",function(ev){
if(ev.source!==window.parent)return;var d=ev.data;if(!d||typeof d!=="object")return;
var kind=typeof d.leaf==="string"?d.leaf:"";
if(kind==="challenge"){
if(typeof d.key!=="string"||(st.key&&st.key!==d.key))return;
var first=!st.key;st.nativeLinks=d.nativeLinks===true;st.key=d.key;st.cap=typeof d.cap==="string"?d.cap:"";st.quote=d.quote!==false;
st.viewState=d.viewState&&typeof d.viewState==="object"?d.viewState:null;
if(document.readyState!=="loading")restoreViewState(st.viewState);
root.setAttribute("data-leaf-embedded","1");applyHostOptions(d);if(!st.quote)hideQ();
if(Array.isArray(d.draftItems))applyDraftSync(d.draftItems);
if(typeof d.scrollTop==="number"){st.track=true;st.restore=d.scrollTop;if(st.restore>0&&document.readyState!=="complete")window.addEventListener("load",scheduleReport,{once:true});}
if(!st.nativeLinks){linkifyRefs();if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",linkifyRefs);}
if(Array.isArray(d.annotationItems))applyAnnotationHighlights(d.annotationItems);
post({leaf:"ready"});if(first)Object.keys(pageRequests).forEach(function(id){pageRequests[id].send();});earlyErrors.splice(0).forEach(post);report();watch();return;}
if(!st.key||d.key!==st.key)return;
if(kind==="copyResult"&&typeof d.id==="string"&&(d.cap===undefined||d.cap===st.cap)){
if(copies[d.id])copies[d.id](d.ok);return;}
if(kind==="findText"&&d.cap===st.cap&&typeof d.text==="string"){stopRestore();(${revealArtifactMatch.toString()})(document.body,d.text);return;}
if(kind==="theme"){applyHostOptions(d);if(typeof d.quote==="boolean"){st.quote=d.quote;if(!st.quote)hideQ();}return;}
if(kind==="draftSync"){applyDraftSync(d.items);return;}
if(kind==="annotationSync"){applyAnnotationHighlights(d.items);return;}
if(kind==="readText"&&typeof d.id==="string"&&d.id){var res=null;try{res=readPlainText();}catch(e){}if(res!==null)post({leaf:"textResult",id:d.id,text:res});return;}
var pending=pageRequests[d.reqId];
if(pending&&pending.kind===kind&&d.cap===st.cap){
var result={ok:d.ok===true,revision:d.revision,state:d.state};
if(d.conflict)result.conflict=true;
pending.finish(result);return;}
if(kind==="draftResult"&&typeof d.id==="string"){var cb=st.pending[d.id];if(cb){delete st.pending[d.id];cb(d);}}
});
if(!window.leafBridge){window.leafBridge={
isConnected:isConnected,
copyText:copyText,
getPageState:function(){return pageRequest({leaf:"page-state:get"});},
setPageState:function(state,opts){return pageRequest({leaf:"page-state:set",state:state,expectedRevision:opts&&opts.expectedRevision});},
setDraft:function(v,o){return draft(v,o&&o.mode==="append"?"append":"replace_block");},
appendDraft:function(v){return draft(v,"append");},
toggleDraftItem:function(id,v,o){var sid=text(id),g=o&&o.group!=null?text(o.group):"";var el=st.lastClickEl||findPressedTarget(document.activeElement);if(el&&el.hasAttribute&&el.hasAttribute("aria-pressed")&&!el.hasAttribute("data-item"))st.boundEls[itemKey(sid,g)]=el;return draft(v,"toggle",{id:sid,group:g,synced:isUiSyncedItem(sid,g)});},
getDraftItems:function(){return copyItems();},
onDraftSync:function(fn){if(typeof fn!=="function")return function(){};st.draftListeners.push(fn);if(st.draftSynced){try{fn(copyItems());}catch(e){}}return function(){var idx=st.draftListeners.indexOf(fn);if(idx>=0)st.draftListeners.splice(idx,1);};},
openLink:function(u){var raw=text(u),tr=raw.trim();if(isRelHref(tr)){var act=classifyLinkTarget(tr);return act&&act.kind==="link"?post(withGesture({leaf:"openLink",url:act.url})):false;}return post(withGesture({leaf:"openLink",url:raw}));},
openRef:function(r){var t=text(r).trim();return ISSUE_REF_ID.test(t)?post(withGesture({leaf:"openRef",target:t})):false;}
};}
if(window.parent!==window)try{
if(navigator.clipboard)navigator.clipboard.writeText=writeText;
else Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:writeText}});
}catch(e){}
function tabButtons(list){return Array.from(list.querySelectorAll("[data-tab]")).filter(function(b){return b.closest("[data-leaf-tabs]")===list;});}
function tabs(list,selected){
var buttons=tabButtons(list);
list.setAttribute("role","tablist");
selected=selected||buttons.find(function(b){return b.getAttribute("aria-selected")==="true";})||buttons[0];
buttons.forEach(function(b){
var id=b.getAttribute("data-tab"),panel=document.getElementById(b.getAttribute("aria-controls")||id),on=b===selected;
if(!panel)panel=Array.from(document.querySelectorAll("[data-leaf-panel],[data-panel]")).find(function(p){return (p.getAttribute("data-leaf-panel")||p.getAttribute("data-panel"))===id;});
b.setAttribute("role","tab");b.setAttribute("aria-selected",String(on));b.tabIndex=on?0:-1;
if(panel&&panel!==b&&!panel.contains(list)){
panel.id=panel.id||id;b.setAttribute("aria-controls",panel.id);panel.setAttribute("role","tabpanel");panel.hidden=!on;
}
});
}
function captureViewState(){
var ts=Array.from(document.querySelectorAll("[data-leaf-tabs]")).map(function(list){return tabButtons(list).findIndex(function(b){return b.getAttribute("aria-selected")==="true";});});
var ds=Array.from(document.querySelectorAll("details")).map(function(d,i){return d.open?i:-1;}).filter(function(i){return i>=0;});
return {tabs:ts,details:ds};
}
function reportViewState(){if(st.key)post({leaf:"viewState",state:captureViewState()});}
function restoreViewState(v){
if(!v||!document.querySelectorAll)return;
var ts=Array.isArray(v.tabs)?v.tabs:[], lists=Array.from(document.querySelectorAll("[data-leaf-tabs]"));
lists.forEach(function(list,i){var target=tabButtons(list)[ts[i]];if(target)tabs(list,target);});
var open={};if(Array.isArray(v.details))v.details.forEach(function(i){if(Number.isInteger(i)&&i>=0)open[i]=true;});
Array.from(document.querySelectorAll("details")).forEach(function(d,i){d.open=!!open[i];});
}
function enhance(){
if(!document.querySelectorAll)return;
syncDraftDom();
document.querySelectorAll("[data-leaf-tabs]").forEach(function(l){tabs(l);});
restoreViewState(st.viewState);
}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",enhance);else enhance();
function interact(e){
if(e.defaultPrevented||e.isComposing||!e.target||!e.target.closest)return;
var el=e.target.closest("[data-leaf-choice],[data-tab]"),key=e.key;
if(!el||el.disabled||el.getAttribute("aria-disabled")==="true")return;
var tab=el.hasAttribute("data-tab"),list=el.closest(tab?"[data-leaf-tabs]":"[data-leaf-group]");
if(tab&&!list)return;
if(key&&/^(Arrow(Left|Right|Up|Down)|Home|End)$/.test(key)&&list){
var opts=Array.from(list.querySelectorAll(tab?"[data-tab]":"[data-leaf-choice]")).filter(function(b){return !b.disabled;}),n=opts.length;
if(!n)return;
e.preventDefault();el=opts[key==="Home"?0:key==="End"?n-1:(opts.indexOf(el)+(/Left|Up/.test(key)?-1:1)+n)%n];el.focus();if(!tab)return;
}else if(key&&key!=="Enter"&&key!==" ")return;
e.preventDefault();
if(tab){tabs(list,el);reportViewState();scheduleReport();return;}
var c=choiceInfo(el);
if(!ITEM_ID.test(c.id)||c.group&&!ITEM_ID.test(c.group)||gestureless()||!c.value.trim()||c.value.length>MAX)return;
var on=el.getAttribute("aria-pressed")!=="true";
if(c.group)document.querySelectorAll("[data-leaf-choice]").forEach(function(b){if(choiceInfo(b).group===c.group)b.setAttribute("aria-pressed","false");});
el.setAttribute("aria-pressed",String(on));
if(!isConnected())return;
draft(c.value,"toggle",{id:c.id,group:c.group,synced:st.draftSynced}).then(function(r){if(!r.ok)syncDraftDom();});
}
document.addEventListener("click",interact);
document.addEventListener("keydown",interact);
document.addEventListener("toggle",function(e){if(e.target&&String(e.target.tagName||"").toUpperCase()==="DETAILS")reportViewState();},true);
function parseHttpBase(){
try{
var s=(typeof document.baseURI==="string"&&document.baseURI)||(window.location&&window.location.href)||"";
if(!s)return null;
var u=new URL(s);
return u.protocol==="http:"||u.protocol==="https:"?u:null;
}catch(e){return null;}
}
function isRelHref(s){
return s.length>0&&s.charAt(0)!=="/"&&s.charAt(0)!=="#"&&s.charAt(0)!=="?"&&!SCHEME_RE.test(s)&&!/[\\\\\\x00-\\x1f\\x7f]/.test(s);
}
function resolveDeliverableRel(raw,b){
var m=BASE_DELIV_RE.exec(b.pathname);
if(!m)return new URL(raw,b).href;
var qIdx=raw.search(/[?#]/),pathPart=qIdx>=0?raw.slice(0,qIdx):raw,suffix=qIdx>=0?raw.slice(qIdx):"";
var relStack=[],upCount=0,rawSegs=pathPart.split("/"),i,seg,dSeg;
for(i=0;i<rawSegs.length;i++){
seg=rawSegs[i];
if(!seg||seg===".")continue;
try{dSeg=decodeURIComponent(seg);}catch(e){return null;}
if(!dSeg||dSeg.indexOf("/")>=0||dSeg.indexOf("\\\\")>=0||dSeg.indexOf("\\0")>=0)return null;
if(dSeg===".")continue;
if(dSeg===".."){if(relStack.length>0)relStack.pop();else upCount++;}
else relStack.push(dSeg);
}
if(!upCount&&!relStack.length)return null;
if(upCount===0&&m[5]==="/")return new URL(raw,b).href;
var parentPath;
try{parentPath=decodeURIComponent(m[2]);}catch(e){return null;}
if(!parentPath||parentPath.indexOf("\\0")>=0)return null;
var pNorm=parentPath.replace(/\\\\/g,"/"),pm=ROOT_PREFIX_RE.exec(pNorm);
var rootPrefix=pm?pm[1]:"",rest=pm?pm[2]:pNorm,pSegs=rest.split("/"),clean=[];
for(i=0;i<pSegs.length;i++){
if(!pSegs[i])continue;
if(pSegs[i]==="."||pSegs[i]==="..")return null;
clean.push(pSegs[i]);
}
if((!rootPrefix&&clean.length<2)||(rootPrefix&&clean.length<1)||!relStack.length)return null;
var dirSegs=clean.slice(0,clean.length-1),dIdx=-1;
for(i=0;i<dirSegs.length;i++){
var low=dirSegs[i].toLowerCase();
if(low==="deliverables"||low==="deliver")dIdx=i;
}
var minKeep=dIdx>=0?dIdx+1:(!rootPrefix?1:Math.min(1,dirSegs.length));
if(upCount>dirSegs.length-minKeep)return null;
var targetPath=rootPrefix+dirSegs.slice(0,dirSegs.length-upCount).concat(relStack).join("/");
var ep=HTML_EXT_RE.test(targetPath)?"page":"raw";
return b.origin+m[1]+"/api/deliverables/"+encodeURIComponent(targetPath)+"/1/"+ep+suffix;
}
function classifyLinkTarget(raw){
var t=text(raw).trim();
if(!t||t.charAt(0)==="#"||t.charAt(0)==="?")return null;
var b=parseHttpBase();
if(isRelHref(t)){
if(!b)return null;
var relUrl=resolveDeliverableRel(t,b);
return relUrl?{kind:"link",url:relUrl}:null;
}
if(t.charAt(0)==="/"){
if(t.charAt(1)==="/"||t.charAt(1)==="\\\\"||/[\\\\\\x00-\\x1f\\x7f]/.test(t))return null;
if(b){
var ru;try{ru=new URL(t,b);}catch(e){return null;}
var bIdx=b.pathname.indexOf("/api/deliverables/");
var prefix=bIdx>0?b.pathname.slice(0,bIdx):"";
var path=prefix&&ru.pathname.indexOf(prefix+"/")===0?ru.pathname.slice(prefix.length):ru.pathname;
var iss=ISSUE_PATH_RE.exec(path);
if(iss)return {kind:"ref",target:iss[1]};
return ru.pathname.indexOf(prefix+"/api/deliverables/")===0?{kind:"link",url:ru.href}:null;
}
var pu;try{pu=new URL(t,"http://leaf.local");}catch(e){return null;}
var piss=ISSUE_PATH_RE.exec(pu.pathname);
if(piss)return {kind:"ref",target:piss[1]};
return pu.pathname.indexOf("/api/deliverables/")===0?{kind:"link",url:pu.pathname+pu.search+pu.hash}:null;
}
var u;
try{u=t.indexOf("//")===0&&b?new URL(t,b):new URL(t);}catch(e){return null;}
if(u.protocol!=="http:"&&u.protocol!=="https:")return null;
if(b&&u.origin===b.origin){
var bIdx2=b.pathname.indexOf("/api/deliverables/");
var prefix2=bIdx2>0?b.pathname.slice(0,bIdx2):"";
var path2=prefix2&&u.pathname.indexOf(prefix2+"/")===0?u.pathname.slice(prefix2.length):u.pathname;
var iss2=ISSUE_PATH_RE.exec(path2);
if(iss2)return {kind:"ref",target:iss2[1]};
if(u.pathname.indexOf(prefix2+"/api/deliverables/")!==0)return null;
}
return {kind:"link",url:u.href};
}
function findAnchorTarget(el){
while(el&&el!==document){
if(el.tagName){var tg=String(el.tagName).toUpperCase();if(tg==="A"||tg==="AREA")return el;}
el=el.parentNode||el.host;
}
return null;
}
function openIssueRef(ev,ref){
ev.__leafDeliverableHandled=true;
var fn=window.leafBridge&&typeof window.leafBridge.openRef==="function"?window.leafBridge.openRef:null;
var ok=fn?fn(ref):post(withGesture({leaf:"openRef",target:ref}));
if(ok!==false)ev.preventDefault();
}
function handleAnchorClick(ev){
if(st.nativeLinks||ev.defaultPrevented||ev.__leafDeliverableHandled||!st.key||root.getAttribute("data-leaf-embedded")!=="1")return;
if(typeof ev.button==="number"&&ev.button!==0)return;
if(ev.altKey)return;
var el=findAnchorTarget(ev.target);
if(!el||typeof el.getAttribute!=="function")return;
var ref=el.getAttribute("data-leaf-issue-ref"),raw=el.getAttribute("href")||el.getAttribute("xlink:href");
if(el.hasAttribute("download")){
// An opaque frame cannot use download on HTTP links. Only the host can
// click a same-origin deliverable anchor. Leave blob and data URLs alone.
var b=parseHttpBase();
if(!b||el.origin!==b.origin||el.pathname.indexOf("/api/deliverables/")<0)return;
var file=classifyLinkTarget(raw);
if(!file||file.kind!=="link")return;
var url=new URL(file.url);
url.searchParams.set("download","1");
if(post(withGesture({leaf:"download",url:url.href,name:el.getAttribute("download")}))){
ev.__leafDeliverableHandled=true;ev.preventDefault();}
return;}
if(!ref&&raw&&raw.indexOf("#leaf-ref:")===0){try{ref=decodeURIComponent(raw.slice(10));}catch(e){ref="";}}
if(ref&&ISSUE_REF_ID.test(ref))return openIssueRef(ev,ref);
if(!raw||raw.charAt(0)==="#")return;
var act=classifyLinkTarget(raw);
if(!act)return;
if(act.kind==="ref")return openIssueRef(ev,act.target);
ev.__leafDeliverableHandled=true;
var fn=window.leafBridge&&typeof window.leafBridge.openLink==="function"?window.leafBridge.openLink:null;
var ok=fn?fn(act.url):post(withGesture({leaf:"openLink",url:act.url}));
if(ok!==false)ev.preventDefault();
}
document.addEventListener("click",function(ev){
st.lastClickEl=findPressedTarget(ev.target);setTimeout(function(){st.lastClickEl=null;},0);
var a=findAnchorTarget(ev.target);
if(a&&typeof a.addEventListener==="function"&&typeof a.removeEventListener==="function"){
var once=function(e){a.removeEventListener("click",once,false);handleAnchorClick(e);};
a.addEventListener("click",once,false);
setTimeout(function(){a.removeEventListener("click",once,false);},0);
}
},true);
document.addEventListener("click",handleAnchorClick);
var qBtn=null,qQuoteBtn=null,qText="",qRange=null,qTimer=0,qBusy=false;
var indexAnnotationText=${indexAnnotationText.toString()};
function applyAnnotationHighlights(items){
st.annotationItems=Array.isArray(items)?items.slice(0,128):[];
if(st.annotationStyle&&st.annotationStyle.parentNode)st.annotationStyle.parentNode.removeChild(st.annotationStyle);
st.annotationStyle=null;
if(typeof CSS==="undefined"||!CSS.highlights||!CSS.highlights.set)return;
var style=document.createElement("style");style.textContent="::highlight(leaf-annotation){background:var(--accent-surface,#d9efe5);color:inherit;text-decoration:underline;text-decoration-color:var(--accent,#116349);text-decoration-thickness:2px;text-underline-offset:2px}";document.head.appendChild(style);st.annotationStyle=style;
var hit=new Highlight(),index=st.annotationItems.length&&indexAnnotationText(document.body);
for(var i=0;i<st.annotationItems.length;i++){var range=index.find(st.annotationItems[i]);if(range)hit.add(range);}
CSS.highlights.set("leaf-annotation",hit);
}
function hideQ(){qRange=null;clearTimeout(qTimer);qTimer=0;qBusy=false;if(qBtn)qBtn.style.display="none";if(qQuoteBtn)qQuoteBtn.style.display="none";qText="";}
function showQFeedback(msg,ms){if(!qBtn)return;qBtn.textContent=msg;clearTimeout(qTimer);qTimer=setTimeout(function(){if(qBtn)qBtn.textContent="引用追问";hideQ();},ms);}
function ensureQ(){
if(qBtn)return qBtn;if(!document.body)return null;
var b=document.createElement("button"),a=document.createElement("button");b.type="button";a.type="button";b.setAttribute("data-leaf-sel-quote","1");a.setAttribute("data-leaf-sel-annotation","1");b.textContent="引用追问";a.textContent="+ 批注";
b.style.cssText=a.style.cssText="position:fixed;z-index:2147483647;display:none;align-items:center;padding:4px 10px;border-radius:7px;border:1px solid var(--edge,CanvasText);background:var(--sheet,Canvas);color:var(--ink,CanvasText);font:500 12px/1.3 var(--font-ui,system-ui,sans-serif);cursor:pointer;";
function grabFocus(){qBusy=true;try{if(window.focus)window.focus();b.focus();}catch(e){}}
b.addEventListener("pointerdown",grabFocus);
b.addEventListener("mousedown",grabFocus);
b.addEventListener("click",function(){
var t=qText;qBusy=false;if(!t||qTimer)return;
qText="";window.getSelection()?.removeAllRanges();
draft(t,"append",{quote:true}).then(function(r){
if(r&&r.ok){showQFeedback(r.status==="removed"?"已取消引用":r.status==="kept_user_edit"?"已保留修改":"已加入草稿",900);}
else{showQFeedback(r&&r.error==="no_issue"?"当前无关联工单":"引用未生效，请重试",1500);}
});
});
a.addEventListener("pointerdown",grabFocus);a.addEventListener("mousedown",grabFocus);
a.addEventListener("click",function(){
var t=qText;qBusy=false;if(!t||qTimer)return;
var context=qRange&&indexAnnotationText(document.body).context(qRange);
post(withGesture({leaf:"annotate",id:"ann-"+Date.now().toString(36),text:t,beforeText:context?.beforeText,afterText:context?.afterText}));
window.getSelection()?.removeAllRanges();hideQ();
});
document.body.appendChild(b);document.body.appendChild(a);qBtn=b;qQuoteBtn=a;return b;
}
function syncQ(){
if(qBusy||qTimer)return;
if(!st.key||!st.quote||root.getAttribute("data-leaf-embedded")!=="1"){hideQ();return;}
var sel=window.getSelection?window.getSelection():null;
if(!sel||sel.isCollapsed||sel.rangeCount===0){if(qText)hideQ();return;}
var a=document.activeElement;
if(a&&(a.tagName==="INPUT"||a.tagName==="TEXTAREA"||a.isContentEditable)){hideQ();return;}
var t=String(sel.toString()||"").trim();
if(!t){hideQ();return;}
var b=ensureQ();if(!b)return;
var range=sel.getRangeAt(0),rect=range.getBoundingClientRect();
var common=range.commonAncestorContainer,el=common&&(common.nodeType===1?common:common.parentElement);
var table=el&&el.closest&&el.closest("table");
if(table&&!el.closest("th,td")&&range.intersectsNode)t=readPlainText(table,range)||t;
var vh=window.innerHeight||root.clientHeight||0,vw=window.innerWidth||root.clientWidth||0;
if(rect.bottom<0||(rect.bottom===0&&rect.height>0)||(vh>0&&rect.top>=vh)||rect.right<0||(vw>0&&rect.left>=vw)){
// The selection can scroll back into view without another selectionchange.
b.style.display=qQuoteBtn.style.display="none";return;
}
// Keep overflow visible to the parent quote formatter even when the bridge must cap the payload.
var nextText=t.length>MAX?t.slice(0,MAX-1).replace(/[\\uD800-\\uDBFF]$/,"")+"…":t;
qText=nextText;qRange=range.cloneRange?.();b.textContent="引用追问";
var top=Math.max(8,Math.min(vh-44,rect.top>36?rect.top-34:rect.bottom+8));
var left=Math.max(8,Math.min((vw||600)-96,rect.left));
b.style.top=Math.round(top)+"px";b.style.left=Math.round(left)+"px";b.style.display="inline-flex";if(qQuoteBtn){qQuoteBtn.style.top=Math.round(top)+"px";qQuoteBtn.style.left=Math.round(left+b.offsetWidth+4)+"px";qQuoteBtn.style.display="inline-flex";}
}
function clearBusySoon(){if(qBusy)setTimeout(function(){qBusy=false;},0);}
document.addEventListener("keydown",function(ev){if(ev.defaultPrevented||ev.isComposing||!st.key)return;if((ev.metaKey||ev.ctrlKey)&&!ev.altKey&&!ev.shiftKey&&String(ev.key||"").toLowerCase()==="k"){ev.preventDefault();if(!ev.repeat){hideQ();post({leaf:"commandPalette"});}return;}if(ev.key!=="Escape")return;var a=document.activeElement;if(a&&(a.tagName==="INPUT"||a.tagName==="TEXTAREA"||a.tagName==="SELECT"||a.isContentEditable))return;hideQ();post({leaf:"escape"});});
document.addEventListener("mouseup",syncQ);
document.addEventListener("touchend",syncQ);
document.addEventListener("keyup",syncQ);
document.addEventListener("selectionchange",syncQ);
document.addEventListener("scroll",function(){if(qText)syncQ();},true);
window.addEventListener("scroll",function(){if(qText)syncQ();if(st.track&&!st.restore)post({leaf:"scroll",top:Math.max(0,window.scrollY)});});
window.addEventListener("resize",syncQ);
window.addEventListener("mouseup",clearBusySoon);
window.addEventListener("pointerup",clearBusySoon);
})();`;

const HTML_SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "IFRAME", "OBJECT", "EMBED", "CANVAS"]);
const HTML_PARA_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6", "P", "BLOCKQUOTE", "PRE", "TABLE", "UL", "OL", "DL", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "NAV", "FIGURE", "DETAILS", "HR"]);
const HTML_LINE_TAGS = new Set(["DIV", "LI", "TR", "DT", "DD", "FIGCAPTION", "SUMMARY", "CAPTION", "ADDRESS", "FORM", "FIELDSET"]);
const DISPLAY_NONE_RE = /(?:^|;)\s*display\s*:\s*none\b/i;

export function extractHtmlPlainText(rawHtml: string): string {
	if (!rawHtml) return "";
	if (typeof DOMParser === "undefined") {
		return rawHtml.replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(?:p|div|h[1-6]|li|tr|blockquote|pre|section|article|header|footer)>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/ +\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
	}
	const doc = new DOMParser().parseFromString(rawHtml, "text/html");
	let out = "", rowCell = false;
	const pushBreak = (n: number) => {
		if (!out) return;
		const trailing = /\n+$/.exec(out)?.[0].length ?? 0;
		if (trailing < n) out += "\n".repeat(n - trailing);
	};
	const pushText = (val: string, inPre: boolean) => {
		if (!val) return;
		if (inPre) { out += val.replace(/\r\n?/g, "\n"); return; }
		let collapsed = val.replace(/[ \t\r\n\f\u00a0]+/g, " ");
		if (!out || /[ \t\n]$/.test(out)) collapsed = collapsed.replace(/^ /, "");
		if (collapsed) out += collapsed;
	};
	const walk = (node: Node, inPre: boolean) => {
		if (node.nodeType === 3) { pushText(node.nodeValue ?? "", inPre); return; }
		if (node.nodeType !== 1) return;
		const el = node as Element, tag = el.tagName.toUpperCase();
		if (HTML_SKIP_TAGS.has(tag) || el.hasAttribute("hidden") || el.hasAttribute("data-leaf-sel-quote") || DISPLAY_NONE_RE.test(el.getAttribute("style") ?? "")) return;
		if (tag === "BR") { out += "\n"; return; }
		if (tag === "HR") { pushBreak(2); return; }
		if (tag === "TEXTAREA") { pushText((el as HTMLTextAreaElement).value ?? el.textContent ?? "", true); return; }
		if (tag === "SELECT") { pushText(Array.from((el as HTMLSelectElement).options).filter((o) => o.selected).map((o) => (o.textContent ?? "").trim()).filter(Boolean).join(", "), false); return; }
		if (tag === "INPUT") {
			const it = ((el as HTMLInputElement).type || el.getAttribute("type") || "text").toLowerCase();
			if (it !== "hidden" && it !== "password") pushText(it === "checkbox" || it === "radio" ? ((el as HTMLInputElement).checked ? "[x] " : "[ ] ") : ((el as HTMLInputElement).value ?? ""), false);
			return;
		}
		if (tag === "SVG") {
			for (const label of el.querySelectorAll("text,foreignObject")) { pushBreak(1); walk(label, false); pushBreak(1); }
			return;
		}
		if (tag === "TABLE") {
			const lines: string[] = [];
			let hasText = false;
			const visible = (node: Element) => !node.hasAttribute("hidden") && !DISPLAY_NONE_RE.test(node.getAttribute("style") ?? "");
			for (const row of Array.from((el as HTMLTableElement).rows)) {
				if (!visible(row) || !visible(row.parentElement!)) continue;
				const cells = Array.from(row.cells).filter(visible);
				if (!cells.length) continue;
				const values = cells.map(cell => {
					const saved = out;
					out = "";
					for (const child of cell.childNodes) walk(child, false);
					const value = out.trim().replace(/\s+/g, " ").replace(/\|/g, "\\|");
					out = saved;
					return value;
				});
				if (values.some(Boolean)) hasText = true;
				lines.push("| " + values.join(" | ") + " |");
				if (lines.length === 1 && cells.some(cell => cell.tagName === "TH")) lines.push("| " + cells.map(() => "---").join(" | ") + " |");
			}
			if (hasText) { pushBreak(2); out += lines.join("\n"); pushBreak(2); }
			return;
		}
		if (tag === "TR") { const prev = rowCell; rowCell = false; pushBreak(1); for (let c = el.firstChild; c; c = c.nextSibling) walk(c, inPre); pushBreak(1); rowCell = prev; return; }
		if (tag === "TD" || tag === "TH") { if (rowCell) out += "\t"; rowCell = true; for (let c = el.firstChild; c; c = c.nextSibling) walk(c, inPre); return; }
		if (tag === "DETAILS" && !el.hasAttribute("open")) { pushBreak(2); const s = Array.from(el.children).find((c) => c.tagName.toUpperCase() === "SUMMARY"); if (s) walk(s, inPre); pushBreak(2); return; }
		const isPara = HTML_PARA_TAGS.has(tag), isLine = HTML_LINE_TAGS.has(tag);
		if (isPara) pushBreak(2); else if (isLine) pushBreak(1);
		for (let c = el.firstChild; c; c = c.nextSibling) walk(c, inPre || tag === "PRE");
		if (isPara) pushBreak(2); else if (isLine) pushBreak(1);
	};
	if (doc.body) walk(doc.body, false);
	const bodyText = out.replace(/ +\t/g, "\t").replace(/ +\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/^[ \n]+|[ \n]+$/g, "");
	return bodyText.trim() ? bodyText : (doc.title ?? "").trim();
}

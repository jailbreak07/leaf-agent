// Opaque-frame bridge runtime interactions: postMessage dispatcher, window.leafBridge API,
// tab/details view-state sync, deliverable link/download handling, and annotation/quote popovers.
import { indexAnnotationText, revealArtifactMatch } from "./helpers.ts";

export const BRIDGE_RUNTIME_INTERACTIONS = `window.addEventListener("message",function(ev){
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
openLink:function(u){var raw=text(u),tr=raw.trim();if(isRelHref(tr)){var act=classifyLinkTarget(tr);return act&&act.kind==="link"?post({leaf:"openLink",url:act.url}):false;}return post({leaf:"openLink",url:raw});},
openRef:function(r){var t=text(r).trim();return ISSUE_REF_ID.test(t)?post({leaf:"openRef",target:t}):false;}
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
var ok=fn?fn(ref):post({leaf:"openRef",target:ref});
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
if(post({leaf:"download",url:url.href,name:el.getAttribute("download")})){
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
var ok=fn?fn(act.url):post({leaf:"openLink",url:act.url});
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
post({leaf:"annotate",id:"ann-"+Date.now().toString(36),text:t,beforeText:context?.beforeText,afterText:context?.afterText});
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

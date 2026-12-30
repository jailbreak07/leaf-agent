// Core opaque-frame bridge runtime: state, plain-text reader, issue-ref linkification,
// theme/token sync, resize/scroll restore, RPC/clipboard, and draft DOM synchronization.
export const BRIDGE_RUNTIME_CORE = `(function(){"use strict";
if(window.__leafArtifactBridge)return;window.__leafArtifactBridge=true;
var root=document.documentElement,st={key:null,cap:"",seq:0,pending:{},quote:true,hostTheme:false,rawItems:[],draftItems:[],draftSynced:false,draftListeners:[],annotationItems:[],annotationStyle:null,boundEls:{},itemTexts:{},lastClickEl:null,viewState:null},ro=null;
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
function focusFrameOnTrustedInput(ev){if(ev&&ev.isTrusted===true&&(!document.hasFocus||!document.hasFocus())){try{if(window.focus)window.focus();}catch(e){}}}
["pointerdown","touchstart","mousedown"].forEach(function(name){window.addEventListener(name,focusFrameOnTrustedInput,true);});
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
var copies=Object.create(null);
function copyText(value){return new Promise(function(resolve){
var id="lb-copy-"+(++st.seq);
function finish(ok){clearTimeout(timer);delete copies[id];resolve(ok===true);}
var timer=setTimeout(finish,5000);
copies[id]=finish;
if(!post({leaf:"copyText",piplus:"copyText",id:id,text:text(value)}))finish(false);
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
var m={leaf:"draft",text:t,mode:mode};if(x){if(x.id!=null)m.itemId=x.id;if(x.group)m.group=x.group;if(x.quote)m.quote=true;if(x.synced)m.synced=true;}
return request(m);}`;

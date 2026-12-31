import { randomBytes } from 'node:crypto';
import { ARTIFACT_QUOTE_LIMIT, formatArtifactQuote, forwardPageState, indexAnnotationText } from '../../../platform/src/artifact-bridge.ts';
import { BRIDGE_RUNTIME, createArtifactDraftTools } from '../../../platform/src/index.ts';
import { connectAnnotationHighlights, mountAnnotationRail, packReportAnnotations } from './deliverable-view-annotations.ts';

function formatDeliverableTitle(raw?: string | null): string {
  const cleaned = typeof raw === 'string'
    ? raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  if (!cleaned) return '交付物回复';
  return cleaned.length > 120 ? `${cleaned.slice(0, 119)}…` : cleaned;
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function standaloneSkin(value?: string | null) {
  return value === 'linen' || value === 'slate' || value === 'iris' ? value : 'estuary';
}

export function bridgedPage(page: string): Buffer {
  // Run before author scripts, preserving standards mode. The original page CSP still applies.
  const colorSchemeBridge = `(() => {
    const root = document.documentElement, originals = new WeakMap();
    if (typeof MutationObserver === 'undefined') return;
    function sync(rules, theme) { for (const rule of rules) {
      if (rule instanceof CSSMediaRule) {
        const original = originals.get(rule) || rule.media.mediaText;
        if (original.includes('prefers-color-scheme')) {
          originals.set(rule, original);
          const query = theme === 'dark' || theme === 'light'
            ? original.replace(/\\(\\s*prefers-color-scheme\\s*:\\s*(dark|light)\\s*\\)/gi, (_, mode) => mode.toLowerCase() === theme ? '(min-width: 0px)' : '(max-width: -1px)')
            : original;
          if (rule.media.mediaText !== query) rule.media.mediaText = query;
        }
      }
      if (rule.cssRules) sync(rule.cssRules, theme);
    }}
    function scan() { document.querySelectorAll('style').forEach(style => { if (style.sheet && !style.hasAttribute('data-leaf-artifact-base') && /prefers-color-scheme/i.test(style.textContent || '')) sync(style.sheet.cssRules, root.dataset.theme); }); }
    const observer = new MutationObserver(records => { for (const record of records) {
      if (record.target.localName === 'style') scan();
      else for (const node of record.addedNodes) if (node.localName === 'style') scan();
    }});
    observer.observe(root, { childList: true, subtree: true });
    document.addEventListener('DOMContentLoaded', () => { observer.disconnect(); scan(); }, { once: true });
    new MutationObserver(scan).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
  })();`;
  const annotations = `(${connectAnnotationHighlights.toString()})(${indexAnnotationText.toString()});`;
  return Buffer.from(page.replace(/^(?:\s*<!doctype[^>]*>)?/i, prefix =>
    prefix + '<script>' + BRIDGE_RUNTIME + '\n' + annotations + '\n' + colorSchemeBridge + '</script>'));
}

// Render only verified binding and workspace metadata, never raw URL or file content.
export function deliverableView(
  origin: { issue: { id: string; status?: string; title?: string } | null } | null = null,
  scope: { dbEpoch: string; backup: boolean } | null = null,
  title?: string | null,
  skin?: string | null,
) {
  const issueId = origin?.issue?.id ?? null;
  const canReply = origin !== null && (issueId === null || /^I\d{1,12}$/.test(issueId));
  const safeIssueId = canReply && issueId ? issueId : null;
  const workbenchUrl = safeIssueId ? `/issue/${encodeURIComponent(safeIssueId)}` : null;
  const pageTitle = formatDeliverableTitle(title ?? (canReply ? origin?.issue?.title : null));
  const safeSkin = standaloneSkin(skin);
  const nonce = randomBytes(18).toString('base64');
  const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self' data:; frame-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
  const html = String.raw`<!doctype html><html lang="zh" data-skin="${escapeHtmlText(safeSkin)}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${escapeHtmlText(pageTitle)}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style nonce="${nonce}">
:root{color-scheme:light dark;--radius-sm:7px;--sheet:#FCFCFC;--bg:#F2F5F3;--well:#F7F9F8;--ink:#1C2321;--strong:#121C19;--edge:#BFCAC6;--rule:#E1E7E4;--sig:#056957;--sig-ink:#F6FBF8;--font-ui:-apple-system,BlinkMacSystemFont,"Segoe UI Variable","Segoe UI","PingFang SC","Microsoft YaHei","Noto Sans","Liberation Sans","Noto Sans CJK SC","Noto Sans SC",system-ui,sans-serif}
:root[data-skin="swiss"]{--radius-sm:0px}
:root[data-theme="light"]{color-scheme:light}
:root[data-theme="dark"]{color-scheme:dark;--sheet:#1D1F1F;--bg:#141717;--well:#181A1A;--ink:#DBE1DF;--strong:#EDF1F0;--edge:#46524F;--rule:#303635;--sig:#80C6AF;--sig-ink:#152820}
:root[data-skin="linen"]{--sheet:#FCFBF7;--bg:#F2EFE9;--well:#F7F5F0;--ink:#1F1E1B;--strong:#171512;--edge:#CAC3B6;--rule:#E3DFD6;--sig:#0B6956;--sig-ink:#FBF9F5}
:root[data-skin="linen"][data-theme="dark"]{--sheet:#1C1B19;--bg:#151413;--well:#181715;--ink:#E6E2DA;--strong:#F0EDE6;--edge:#4A4740;--rule:#33312D;--sig:#85C8B1;--sig-ink:#16261F}
:root[data-skin="slate"]{--sheet:#FFFFFF;--bg:#F3F4F6;--well:#F8F9FA;--ink:#18191B;--strong:#0F1012;--edge:#C4C8CF;--rule:#E2E5E9;--sig:#096856;--sig-ink:#FAFCFB}
:root[data-skin="slate"][data-theme="dark"]{--sheet:#1A1B1E;--bg:#131416;--well:#16171A;--ink:#E5E7EB;--strong:#F0F1F4;--edge:#454850;--rule:#303238;--sig:#82C7B0;--sig-ink:#14261F}
:root[data-skin="iris"]{--sheet:#FCFCFD;--bg:#EFF1F6;--well:#F5F6F9;--ink:#30394C;--strong:#1C2742;--edge:#C6CAD7;--rule:#DFE3EA;--sig:#3A51AE;--sig-ink:#FAFAFF}
:root[data-skin="iris"][data-theme="dark"]{--sheet:#202530;--bg:#171A21;--well:#1B202A;--ink:#DDE3F0;--strong:#EDF1FA;--edge:#444F60;--rule:#313745;--sig:#9EB1EC;--sig-ink:#1A2141}
html,body{width:100%;height:100%;overflow:hidden}
body{margin:0;height:100dvh;display:flex;flex-direction:column;background:var(--sheet);color:var(--ink);font:14px/1.45 var(--font-ui)}
main{display:flex;flex:1;min-height:0;--rail-width:clamp(316px,24vw,380px)}
iframe{display:block;flex:1;border:0;width:100%;height:100%;min-width:0;min-height:0;background:var(--sheet)}
#workbenchReturn{position:fixed;top:calc(8px + env(safe-area-inset-top, 0px));right:calc(12px + env(safe-area-inset-right, 0px));z-index:1;padding:5px 10px;border:1px solid var(--rule);border-radius:var(--radius-sm);background:var(--well);color:var(--strong);font-size:12px;text-decoration:none}
#workbenchReturn:hover{border-color:var(--edge);background:var(--bg)}
footer{display:flex;align-items:center;gap:8px;flex:none;padding:10px 16px calc(10px + env(safe-area-inset-bottom, 0px));border-top:1px solid var(--rule);background:var(--sheet)}
textarea{box-sizing:border-box;flex:1;min-width:0;resize:none;max-height:min(192px,35dvh);overflow-y:auto;font:inherit;line-height:1.5;padding:8px 12px;border:1px solid var(--edge);border-radius:var(--radius-sm);background:var(--well);color:inherit}
button,#workbenchRelay{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;min-height:36px;padding:0 12px;border-radius:var(--radius-sm);border:1px solid var(--rule);background:var(--sig);color:var(--sig-ink);font:inherit;font-weight:500;text-decoration:none;cursor:pointer}
#replyEditor{min-height:calc(2lh + 18px);field-sizing:content}
button:focus-visible,a:focus-visible{outline:2px solid var(--sig);outline-offset:1px}
textarea:focus{outline:none;border-color:var(--sig);box-shadow:0 0 0 2px color-mix(in srgb,var(--sig) 12%,transparent)}
textarea::placeholder{color:color-mix(in srgb,var(--ink) 65%,var(--sheet))}
#annotationToggle,#annotationPack{color:var(--sig);background:var(--well);white-space:nowrap}
#annotationToggle[aria-expanded=true],#annotationToggle:hover,#annotationPack:enabled:hover{background:color-mix(in srgb,var(--sig) 10%,var(--sheet));border-color:color-mix(in srgb,var(--sig) 32%,var(--rule))}
#annotationRail{box-sizing:border-box;display:flex;flex:none;flex-direction:column;width:var(--rail-width);border-left:1px solid var(--rule);background:var(--well);min-height:0}
#annotationRail button{min-height:30px;padding:0 9px;font-size:13px}
#annotationRail header,.noteActions{display:flex;align-items:center;gap:4px}
#annotationRail header{min-height:48px;padding:0 10px 0 18px;border-bottom:1px solid var(--rule);background:var(--sheet)}
#annotationHeading{margin-right:auto;color:var(--strong);font-weight:600;font-size:14px}
#annotationClose,#annotationCancel,.noteActions button{background:transparent;border-color:transparent;color:color-mix(in srgb,var(--ink) 76%,var(--sheet))}
#annotationRail #annotationClose{font:20px/1 var(--font-ui);width:30px}
#annotationClose:hover,#annotationCancel:hover,.noteActions button:enabled:hover{background:var(--bg);color:var(--strong)}
#annotationScroll{overflow-y:auto;overscroll-behavior:contain;padding:12px;scroll-padding:12px}
#annotationList{display:grid;gap:10px;grid-template-columns:minmax(0,1fr)}
#annotationBar,article{border:1px solid var(--rule);border-radius:calc(var(--radius-sm) * 1.5);background:var(--sheet);padding:12px;overflow-wrap:anywhere}
article{padding-top:6px;cursor:pointer}
article:hover{border-color:var(--edge)}
article:focus-visible{outline:1px solid var(--sig);outline-offset:1px}
#annotationBar,article[aria-current]{border-color:color-mix(in srgb,var(--sig) 46%,var(--rule));outline:none}
#annotationBar:not([hidden])+#annotationList:not(:empty){margin-top:12px}
.noteActions{margin:0 -6px 6px 0;gap:0}
.noteActions span{background:color-mix(in srgb,var(--sig) 10%,var(--sheet));color:var(--sig);font:600 12px/22px var(--font-ui);border-radius:50%;text-align:center;min-width:22px;margin-right:auto}
#annotationRail .noteActions button{padding:0 6px}
.excerpt{padding:8px 10px;background:var(--bg);color:color-mix(in srgb,var(--ink) 82%,var(--sheet));font-size:13px;line-height:1.6;white-space:pre-wrap;border-radius:var(--radius-sm);max-height:6.4em;overflow:auto}
article[aria-current] .excerpt,#annotationExcerpt{background:color-mix(in srgb,var(--sig) 8%,var(--sheet))}
.comment{margin:9px 2px 1px;white-space:pre-wrap;line-height:1.65}
#annotationEditor{display:block;margin:12px 0;width:100%;min-height:88px;field-sizing:content;background:var(--sheet);padding:8px 10px}
#annotationBar .buttons{display:flex;gap:6px;justify-content:flex-end}
button:disabled{opacity:.45;cursor:default}
@media(min-width:1180px){main:has(#annotationRail:not([hidden])) #workbenchReturn{right:calc(var(--rail-width) + 12px)}}
@media(max-width:1179px){
  main{flex-direction:column}
  #annotationRail{width:100%;max-height:min(48dvh,65%);border:0;border-top:1px solid var(--rule)}
  #annotationRail header{min-height:42px}
  #annotationScroll{padding:10px}
  #annotationBar,#annotationList{box-sizing:border-box;max-width:760px;margin:auto}
  #annotationEditor{min-height:70px;max-height:16dvh;margin:8px 0}
  .excerpt{max-height:4.8em}
}
@media(max-width:600px){
  main:has(#annotationRail:not([hidden]))>header{display:flex;justify-content:flex-end;padding:calc(6px + env(safe-area-inset-top, 0px)) 10px 6px}
  main:has(#annotationRail:not([hidden])) #workbenchReturn{position:static}
  footer{flex-wrap:wrap;padding-inline:10px}
  textarea{font-size:16px}
  #replyEditor{flex-basis:100%;order:-1;max-height:min(192px,25dvh)}
  #bringDraft,#workbenchRelay{margin-left:auto}
}
[hidden]{display:none!important}
</style>
<main>
${safeIssueId ? `<header><a id="workbenchReturn" href="${workbenchUrl}">返回工作台 · ${safeIssueId}</a></header>` : ''}
<iframe inert allowfullscreen sandbox="allow-scripts allow-downloads allow-modals" referrerpolicy="no-referrer" title="${escapeHtmlText(pageTitle)}"></iframe>
${canReply ? `<aside id="annotationRail" aria-labelledby="annotationHeading" hidden>
<header><span id="annotationHeading">批注</span><button id="annotationPack" hidden>带入回复</button><button id="annotationClose" aria-label="收起">×</button></header>
<div id="annotationScroll">
<div id="annotationBar" hidden>
<div id="annotationExcerpt" class="excerpt"></div>
<textarea id="annotationEditor" rows="3" maxlength="20000" placeholder="写下对这段内容的修改意见或追问…" aria-label="写下对这段内容的修改意见或追问…"></textarea>
<div class="buttons"><button id="annotationCancel" type="button">取消</button><button id="annotationConfirm" type="button" disabled>保存批注</button></div>
</div>
<div id="annotationList"></div>
</div></aside>` : ''}
</main>
${canReply ? `<footer>
<button id="annotationToggle" aria-expanded="false" aria-controls="annotationRail" hidden>批注</button>
<textarea id="replyEditor" rows="2" maxlength="20000" placeholder="针对这份报告补充意见或直接追问…" aria-label="针对这份报告补充意见或直接追问…"></textarea>
<button id="bringDraft" type="button" disabled>带回工作台</button>
${safeIssueId ? `<a id="workbenchRelay" href="${workbenchUrl}" hidden>已同步草稿 · 回工作台发送</a>` : ''}
</footer>` : ''}
<script nonce="${nonce}">
const frame=document.querySelector('iframe');
const relay=document.querySelector('#workbenchRelay');
const editor=document.querySelector('#replyEditor'), bring=document.querySelector('#bringDraft');
const formatQuote=(${formatArtifactQuote.toString()});
const tools=(${createArtifactDraftTools.toString()})();
const forwardPageState=(${forwardPageState.toString()});
const scope=${JSON.stringify(scope).replaceAll('<', '\\u003c')};
const randomId=()=>crypto.getRandomValues(new Uint32Array(4)).join('-');
const key=randomId(), mountId=randomId();
const issueId=${canReply ? JSON.stringify(issueId) : 'null'}, canReply=${canReply};
const api='/api/deliverables/', mount=location.pathname.slice(0,location.pathname.lastIndexOf(api));
if(issueId&&mount){
  const href=location.origin+mount+'/issue/'+encodeURIComponent(issueId);
  for(const link of [relay,document.querySelector('#workbenchReturn')])if(link)link.href=href;
}
let file=location.pathname.slice(mount.length+api.length).split('/')[0];
try{file=decodeURIComponent(file)}catch{} // Match the Gateway's safeDecodeURIComponent for literal percent signs.
const source=tools.normalizeArtifactSourceId(file);
const draftKey=issueId?'leaf:draft:issue:'+issueId:canReply?'leaf:draft:page:'+source:'';
let rawStorage;
try{rawStorage=window.localStorage??globalThis.localStorage}catch{}
const storage=scope&&draftKey?rawStorage:undefined;
const root=document.documentElement;
const darkMedia=(window.matchMedia??globalThis.matchMedia)?.('(prefers-color-scheme: dark)');
let connected=false, challenged=false, restoring=false, memoryOnly=false;
let currentTheme='', currentSkin='', lastRaw='', lastItems='', lastAnnotations='';
let draft=tools.decodeDraft(draftKey,'');
function resolveTheme(){
  let pref='';
  try{pref=rawStorage?.getItem('leaf.theme')||''}catch{}
  return pref==='light'||pref==='dark'?pref:darkMedia?.matches?'dark':'light';
}
function syncTheme(push=true){
  const next=resolveTheme();
  root?.setAttribute?.('data-theme',next);
  let nextSkin='';
  try{nextSkin=rawStorage?.getItem('leaf.skin')||''}catch{}
  if(!/^[a-z0-9_-]{1,32}$/i.test(nextSkin))nextSkin=${JSON.stringify(safeSkin)};
  root?.setAttribute?.('data-skin',nextSkin);
  if(next!==currentTheme||nextSkin!==currentSkin){
    currentTheme=next;currentSkin=nextSkin;
    if(push&&challenged){const tokens=themeTokens();frame.contentWindow?.postMessage({leaf:'theme',key,theme:next,skin:nextSkin,...(Object.keys(tokens).length?{tokens}:{})},'*');}
  }
  return next;
}
const themeTokenNames=['--bg','--sheet','--well','--bubble','--selected','--hover','--active','--rule','--edge','--card-edge','--input-edge','--input-surface','--strong','--ink','--ink-2','--muted','--faint','--placeholder','--accent','--accent-ink','--accent-surface','--accent-edge','--focus','--link','--inverse','--inverse-ink','--tone-base','--tone-fill','--tone-border','--ok','--ok-ink','--ok-surface','--ok-edge','--warn','--warn-ink','--warn-surface','--warn-edge','--danger','--danger-ink','--danger-surface','--danger-edge','--live','--live-ink','--live-surface','--live-edge','--info','--info-ink','--info-surface','--info-edge','--sig','--sig-ink','--sig-hover','--code-surface','--code-ink','--selection','--segment-on','--segment-track','--sig-active','--priority-urgent','--priority-urgent-bg','--priority-high','--priority-high-bg','--diff-add-surface','--diff-del-surface','--diff-add-ink','--diff-del-ink','--font-ui','--font-mono','--radius-sm','--radius-md','--radius-pill'];
function themeTokens(){
  const out={};
  try{const style=getComputedStyle(root);for(const name of themeTokenNames){const value=style.getPropertyValue(name).trim();if(value&&value.length<=400&&!/[;{}<>]|url|expression|@import/i.test(value))out[name]=value;}}catch{}
  return out;
}
syncTheme(false);
if(darkMedia?.addEventListener)darkMedia.addEventListener('change',()=>syncTheme());
else darkMedia?.addListener?.(()=>syncTheme());
function read(key){try{return storage?.getItem(key)||''}catch{return ''}}
function changedWorkspace(){
  if(!scope||!storage)return false;
  const epoch=read('leaf.workspace.dbEpoch')||tools.readLink(storage,draftKey)?.dbEpoch;
  return !!epoch&&epoch!==scope.dbEpoch;
}
function items(){return tools.selectedItems(draft,source,{includeText:true})}
// Console uses the raw path for Markdown and the normalized frame ID for HTML.
const annotationSource=/\.html?$/i.test(file)?source:file;
const annotationTitle=file.split(/[\\/]/).pop()||document.title;
function annotations(){
  return (draft.annotations||[]).filter(item=>item.sourceId===source||item.sourceId===file);
}
function anchors(notes){
  return notes.map(({id,quote,beforeText,afterText})=>({id,quote,...(beforeText?{beforeText}:{}),...(afterText?{afterText}:{})}));
}
const packReport=(${packReportAnnotations.toString()});
const rail=canReply?(${mountAnnotationRail.toString()})({
  reply:editor,randomId,
  latest:()=>restoring||refresh()?undefined:draft,
  save:next=>{
    if((next.text!==draft.text&&next.text.length>20000)||changedWorkspace())return false;
    const {raw,nextState}=tools.encodeDraft(draftKey,next);
    if(tools.containsSecret(raw,nextState)||(nextState.annotations?.length??0)!==(next.annotations?.length??0))return false;
    save(next);
    return true;
  },
  pack:(state,notes)=>packReport(state,notes,tools),
  reveal:id=>frame.contentWindow?.postMessage({leaf:'revealAnnotation',key,id},'*'),
}):undefined;
// Older WebViews lack field-sizing. Let CSS enforce the same height cap in both paths.
const autoSize=window.CSS?.supports('field-sizing','content');
function resizeEditor(){
  if(!editor?.style||autoSize)return;
  const scroll=editor.scrollTop;
  editor.style.height='auto';
  editor.style.height=(editor.scrollHeight+editor.offsetHeight-editor.clientHeight)+'px';
  editor.scrollTop=scroll;
}
if(editor&&!autoSize)window.addEventListener?.('resize',resizeEditor);
function syncDraftItems(){
  const updated=editor&&editor.value!==draft.text;
  if(updated)editor.value=draft.text;
  const synced=!memoryOnly&&!!draft.text.trim()&&!changedWorkspace();
  if(relay)relay.hidden=!synced;
  if(bring){bring.hidden=!!relay&&!relay.hidden;bring.disabled=!synced}
  resizeEditor();
  if(updated)editor.scrollTop=editor.scrollHeight;
  const selected=items(), signature=JSON.stringify(selected);
  const notes=annotations(), annotationSignature=JSON.stringify(notes);
  if(annotationSignature!==lastAnnotations)rail?.sync(notes);
  if(connected&&signature!==lastItems){
    frame.contentWindow?.postMessage({leaf:'draftSync',key,items:selected},'*');
    lastItems=signature;
  }
  if(connected&&annotationSignature!==lastAnnotations){
    frame.contentWindow?.postMessage({leaf:'annotationSync',key,items:anchors(notes)},'*');
    lastAnnotations=annotationSignature;
  }
}
function backup(){
  if(!scope?.backup||!storage)return;
  void tools.backupDraft(storage,draftKey,lastRaw);
}
function link(revision){
  try{storage?.setItem(tools.linkKey(draftKey),JSON.stringify({page:location.pathname,dbEpoch:scope.dbEpoch,revision}))}catch{}
}
let pendingBackup;
function flushBackup(){
  if(!pendingBackup)return;
  clearTimeout(pendingBackup);pendingBackup=undefined;
  if(!changedWorkspace()&&lastRaw===read(draftKey))backup();
}
function save(next,restoreRevision,typing=false){
  if(pendingBackup){clearTimeout(pendingBackup);pendingBackup=undefined}
  const {raw,nextState}=tools.encodeDraft(draftKey,next);
  draft=nextState;
  const safe=tools.containsSecret(raw,draft)?'':raw;
  memoryOnly=!!raw;
  if(storage&&!changedWorkspace()){
    try{
      if(safe)storage.setItem(draftKey,safe);else storage.removeItem(draftKey);
      lastRaw=safe;memoryOnly=raw!==safe;
      if(restoreRevision!==undefined)link(restoreRevision);
      else if(typing)pendingBackup=setTimeout(flushBackup,300);
      else backup();
    }catch{
      if(lastRaw!==safe){
        try{storage.removeItem(draftKey);lastRaw='';backup()}catch{}
        memoryOnly=true;
      }
    }
  }
  syncDraftItems();
}
function refresh(){
  if(changedWorkspace()){
    // A stale tab must discard its snapshot without clearing the new workspace's draft.
    lastRaw='';memoryOnly=false;if(editor)editor.disabled=true;
    rail?.clear();
    draft=tools.decodeDraft(draftKey,'');
    if(relay)relay.hidden=true;
    syncDraftItems();
    return true;
  }
  const raw=read(draftKey);
  if(lastRaw===raw)return false;
  lastRaw=raw;memoryOnly=false;
  draft=tools.decodeDraft(draftKey,raw);
  if(tools.containsSecret(raw,draft))save(tools.decodeDraft(draftKey,''));
  else syncDraftItems();
  if(relay&&!draft.text.trim())relay.hidden=true;
  return true;
}
async function restore(){
  if(!scope?.backup||!storage||changedWorkspace())return;
  const url=tools.backupUrl(draftKey,location.pathname);
  if(!url)return;
  restoring=true;frame.inert=true;if(editor)editor.disabled=true;
  try{
    const previous=tools.readLink(storage,draftKey);
    const revision=previous?.dbEpoch===scope.dbEpoch?previous.revision:0;
    link(revision);
    const response=await fetch(url,{headers:{'X-Leaf-Draft':scope.dbEpoch},redirect:'error',signal:globalThis.AbortSignal?.timeout?.(5000)});
    if(!response.ok)throw Error();
    const {state}=await response.json();
    if(changedWorkspace()||memoryOnly||refresh()||tools.readLink(storage,draftKey)?.revision!==revision)return;
    if(typeof state?.raw==='string'&&Number.isSafeInteger(state.revision)&&state.revision>revision&&(!lastRaw||revision))save(tools.decodeDraft(draftKey,state.raw),state.revision);
    else if(revision>(state?.revision||0)||(!revision&&lastRaw))backup();
  }catch{ /* Local storage still works when the optional port backup is unavailable. */ }
  finally{restoring=false;frame.inert=!connected;if(editor)editor.disabled=changedWorkspace()}
}
function choiceBoundary(){
  const blocks=draft.choices.filter(c=>c.sourceId===source&&(!c.itemId||tools.itemIdPattern.test(c.itemId))).sort((a,b)=>a.start-b.start);
  let end=0;
  for(const choice of blocks){
    if(!end?choice.start!==0:!/^\n{1,2}$/.test(draft.text.slice(end,choice.start)))break;
    end=choice.start+choice.text.length;
  }
  return end;
}
window.onstorage=e=>{
  if(rawStorage&&(!e.storageArea||e.storageArea===rawStorage)&&(e.key===null||e.key==='leaf.theme'||e.key==='leaf.skin'))syncTheme();
  if(!storage||e.storageArea&&e.storageArea!==storage)return;
  if(e.key===null||e.key===draftKey||e.key==='leaf.workspace.dbEpoch')refresh();
};
window.onbeforeunload=e=>{if(rail?.dirty()||memoryOnly&&(draft.text||draft.annotations?.length)){e.preventDefault();e.returnValue=true}};
window.addEventListener?.('pagehide',flushBackup);
if(editor)editor.oninput=()=>{
  if(!restoring&&!refresh())save({...draft,text:editor.value,pending:undefined},undefined,true);
};
if(bring)bring.onclick=()=>{
  if(restoring||refresh()||memoryOnly||!draft.text.trim())return;
  // An unbound report owns a separate scratch draft. Only an explicit click
  // transfers it to the main composer, preserving any existing text and quote.
  if(!issueId){
    const key='leaf:draft:thread:main', main=tools.decodeDraft(key,read(key));
    const text=[main.text,draft.text].filter(Boolean).join('\n');
    const {raw,nextState}=tools.encodeDraft(key,{...main,text,pending:undefined});
    if(text.length>20000||tools.containsSecret(raw,nextState))return;
    try{storage.setItem(key,raw)}catch{return}
    save(tools.decodeDraft(draftKey,''));
  }
  location.assign(location.origin+mount+(issueId?'/issue/'+issueId:'/'));
};
refresh();restore();
function frameGesture(){
  if(!frame||frame.isConnected===false||frame.hidden||frame.inert)return false;
  const active=navigator.userActivation?.isActive;
  if(active===false)return false;
  return document.activeElement===frame;
}
const rootPrefixRe=/^([A-Za-z0-9._-]{2,}:~\/|~\/|[A-Za-z0-9._-]{2,}:\/|[A-Za-z]:\/|\/)(.*)$/;
function resolveStandaloneHtmlUrl(url){
  const dl=(url.searchParams.get('download')||'').trim().toLowerCase(), fr=(url.searchParams.get('frame')||'').trim().toLowerCase();
  if(dl==='1'||dl==='true'||fr==='1'||fr==='true')return;
  const tail=url.pathname.slice((mount+api).length).replace(/\/+$/,'');
  const segs=tail.split('/').filter(Boolean);
  let isHtmlPage=false;
  if(segs.length===3&&/^\d+$/.test(segs[1])&&segs[2]==='page')isHtmlPage=true;
  else if(segs.length>=5&&/^\d+$/.test(segs[1])&&segs[2]==='page'&&/\.html?$/i.test(segs[segs.length-1])){
    let parentPath='';
    try{parentPath=decodeURIComponent(segs[0])}catch{return}
    if(!parentPath||parentPath.includes('\0'))return;
    const relSegs=[];
    for(const rawSeg of segs.slice(4)){
      let s='';
      try{s=decodeURIComponent(rawSeg)}catch{return}
      if(!s||s==='.'||s==='..'||s.includes('/')||s.includes('\\')||s.includes('\0'))return;
      relSegs.push(s);
    }
    const pNorm=parentPath.replace(/\\/g,'/'), pm=rootPrefixRe.exec(pNorm);
    const rootPrefix=pm?pm[1]:'', rest=pm?pm[2]:pNorm, clean=rest.split('/').filter(Boolean);
    if(!clean.length||clean.some(c=>c==='.'||c==='..'))return;
    url.pathname=mount+api+encodeURIComponent(rootPrefix+[...clean.slice(0,-1),...relSegs].join('/'))+'/'+segs[1]+'/page';
    isHtmlPage=true;
  }
  if(!isHtmlPage)return;
  if(!url.searchParams.has('standalone'))url.searchParams.set('standalone','1');
  if(issueId&&!url.searchParams.has('issueId'))url.searchParams.set('issueId',issueId);
  if((currentSkin==='linen'||currentSkin==='slate'||currentSkin==='iris')&&!url.searchParams.has('skin'))url.searchParams.set('skin',currentSkin);
}
function openLink(m){
  if(!frameGesture())return;
  if(m.leaf==='openRef'){
    if(typeof m.target==='string'&&/^I\d{1,12}$/.test(m.target))window.open(location.origin+mount+'/issue/'+m.target,'_blank','noopener');
    return;
  }
  if(typeof m.url!=='string'||!m.url||/[\\\x00-\x1f\x7f]/.test(m.url)||m.url.startsWith('//'))return;
  let url;
  try{url=new URL(m.url,m.url.startsWith('/')?location.origin:undefined)}catch{return}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password)return;
  const local=url.origin===location.origin;
  if(local){
    if(mount&&url.pathname.startsWith(api))url.pathname=mount+url.pathname;
    if(!url.pathname.startsWith(mount+api))return;
    if(m.leaf==='download'){
      if(typeof m.name!=='string')return;
      const link=document.createElement('a');
      link.href=url.href;link.download=m.name;link.click();return;
    }
    resolveStandaloneHtmlUrl(url);
  }
  if(m.leaf==='download')return;
  window.open(url.href,'_blank',local?'noopener':'noopener,noreferrer');
}
const copyRequestTimes=[];
function canAcceptCopyRequest(now){
  while(copyRequestTimes.length&&copyRequestTimes[0]<=now-10000)copyRequestTimes.shift();
  if(copyRequestTimes.length>=8)return false;
  copyRequestTimes.push(now);return true;
}
async function copyTextInHost(text){
  try{if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(text);return true}}catch{}
  let copyTarget;
  try{
    const selection=window.getSelection?.(), range=document.createRange?.();
    if(!selection||!range||!document.body)return false;
    copyTarget=document.createElement('pre');copyTarget.textContent=text;
    copyTarget.setAttribute('aria-hidden','true');copyTarget.style.cssText='position:fixed;inset:-9999px;opacity:0;pointer-events:none';
    document.body.appendChild(copyTarget);
    range.selectNodeContents(copyTarget);selection.removeAllRanges();selection.addRange(range);
    return !!document.execCommand?.('copy');
  }catch{return false}finally{copyTarget?.remove()}
}
window.onmessage=e=>{
  const m=e.data;
  if(e.source!==frame.contentWindow||e.origin!=='null'||!m||m.key!==key)return;
  if(m.leaf==='ready'){
    connected=true;frame.inert=restoring;
    // The opaque frame may have applied its challenge before its DOM finished
    // enhancing.  A ready handshake is the authoritative point to replay the
    // selected choices so standalone and embedded viewers cannot drift.
    lastItems='';
    syncDraftItems();
    return;
  }
  if(!connected)return;
  if((m.leaf==='copyText'||m.piplus==='copyText')&&(m.leaf===undefined||m.piplus===undefined||m.leaf===m.piplus)){
    const id=typeof m.id==='string'&&/^[\w:-]{1,128}$/.test(m.id)?m.id:'', text=typeof m.text==='string'?m.text:'';
    const allowed=!!id&&text.length<=1048576&&frameGesture()&&canAcceptCopyRequest(Date.now());
    const replyCap=typeof m.cap==='string'?m.cap:'';
    Promise.resolve(allowed?copyTextInHost(text):false).then(ok=>{try{frame.contentWindow?.postMessage({leaf:'copyResult',piplus:'copyResult',key,cap:replyCap,id,ok},'*')}catch{}});
    return;
  }
  if(m.leaf==='openLink'||m.leaf==='openRef'||m.leaf==='download'){openLink(m);return}
  if((m.leaf==='page-state:get'||m.leaf==='page-state:set')&&m.cap===''){
    const endpoint=new URL('./page/state',location.href);if(issueId)endpoint.searchParams.set('issueId',issueId);
    const child=frame.contentWindow;
    forwardPageState(changedWorkspace()?null:endpoint.href,m).then(reply=>{if(reply&&connected&&frame.contentWindow===child)child.postMessage({...reply,key,cap:''},'*')});
    return;
  }
  if(m.leaf==='selectAnnotation'){
    if(canReply&&typeof m.id==='string'&&frameGesture()&&!refresh())rail?.focusCard(m.id);
    return;
  }
  if(m.leaf==='annotate'){
    if(!canReply||!frameGesture()||typeof m.text!=='string'||!m.text.trim()||m.text.length>20000)return;
    if(changedWorkspace())return;
    rail?.edit({
      id:randomId(),sourceId:annotationSource,title:annotationTitle,kind:'text',quote:m.text.trim(),comment:'',
      ...(typeof m.beforeText==='string'?{beforeText:m.beforeText.slice(-512)}:{}),
      ...(typeof m.afterText==='string'?{afterText:m.afterText.slice(0,512)}:{}),
    });
    return;
  }
  if(m.leaf!=='draft')return;
  const result={leaf:'draftResult',piplus:'draftResult',key,id:m.id,ok:false,status:'rejected'};
  const mode=m.mode===undefined?'replace_block':m.mode, toggle=mode==='toggle';
  if(typeof m.id!=='string'||!m.id.trim())result.error='invalid_payload';
  else if(!canReply)result.error='read_only';
  else if(restoring)result.error='restoring';
  else if(!frameGesture())result.error='no_user_gesture';
  else if(typeof m.text!=='string'||(m.quote!==undefined&&typeof m.quote!=='boolean')||
    (m.synced!==undefined&&typeof m.synced!=='boolean')||(!toggle&&(m.itemId!==undefined||m.group!==undefined)))result.error='invalid_payload';
  else if(!m.text.trim())result.error='empty_text';
  else if(m.text.length>20000)result.error='too_long';
  else if(refresh())result.error='draft_changed';
  else if(mode==='append'){
    const extra=m.quote?formatQuote(file.split(/[\\/]/).pop(),m.text,${ARTIFACT_QUOTE_LIMIT}):m.text;
    const text=draft.text+(draft.text&&!draft.text.endsWith('\n')?'\n':'')+extra;
    if(text.length>20000)result.error='too_long';
    else{
      save({...draft,text,pending:undefined});
      result.ok=true;result.status='appended';
    }
  }
  else if(mode==='replace_block'||(toggle&&typeof m.itemId==='string'&&tools.itemIdPattern.test(m.itemId)&&
    (m.group===undefined||typeof m.group==='string'&&tools.itemIdPattern.test(m.group)))){
    const choice=tools.toggleChoice(draft,source,toggle?m.itemId:'',m.text,toggle?m.group:'',m.synced?undefined:mountId,choiceBoundary());
    if(choice.draft.length>20000&&choice.selected)result.error='too_long';
    else{
      save({...draft,text:choice.draft,choices:choice.choices,pending:undefined});
      result.ok=true;result.status=choice.status;
      if(toggle)result.selected=choice.selected;
    }
  }
  else result.error='invalid_payload';
  frame.contentWindow.postMessage(result,'*');
};
frame.onload=()=>{
  connected=false;challenged=true;frame.inert=true;
  const selectedItems=items(), theme=syncTheme(false);
  lastItems=JSON.stringify(selectedItems);lastAnnotations=JSON.stringify(annotations());
  // Only this report's own choices may cross the opaque frame boundary.
  const tokens=themeTokens();
  frame.contentWindow.postMessage({leaf:'challenge',key,cap:'',quote:canReply,readOnly:!canReply,
    draft:selectedItems.map(item=>item.text).join('\n'),selectedItems,draftItems:selectedItems,annotationNavigation:canReply,annotationItems:anchors(annotations()),theme,skin:currentSkin,...(Object.keys(tokens).length?{tokens}:{})},'*');
};
frame.src='?frame=1';
</script></html>`;
  return { csp, buffer: Buffer.from(html) };
}

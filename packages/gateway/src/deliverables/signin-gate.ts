import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

const EXPLICIT_HTML_ACCEPT_RE = /(?:^|,)\s*text\/html\b/i;
const EXPLICIT_JSON_ACCEPT_RE = /(?:^|,)\s*application\/json\b/i;
const WILDCARD_ACCEPT_RE = /(?:^|,)\s*\*\/\*/;

function firstHeaderString(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return (value[0] ?? '').trim();
  return '';
}

/**
 * Distinguishes browser top-level HTML navigations (e.g. tapping a standalone deliverable link
 * from mobile or IM) from XHR/fetch/API/subresource requests that expect raw 401 JSON.
 */
export function isDeliverableHtmlNavigation(req: IncomingMessage, url: URL): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (url.searchParams.get('frame') === '1' || url.searchParams.get('status') === '1') return false;

  if (
    firstHeaderString(req.headers['x-requested-with']) ||
    firstHeaderString(req.headers.authorization) ||
    firstHeaderString(req.headers['x-leaf-token']) ||
    firstHeaderString(req.headers['x-session-key']) ||
    firstHeaderString(req.headers['x-token']) ||
    firstHeaderString(req.headers['x-leaf-root-token'])
  ) {
    return false;
  }

  const fetchDest = firstHeaderString(req.headers['sec-fetch-dest']).toLowerCase();
  if (fetchDest && fetchDest !== 'document') return false;

  const fetchMode = firstHeaderString(req.headers['sec-fetch-mode']).toLowerCase();
  const fetchSite = firstHeaderString(req.headers['sec-fetch-site']).toLowerCase();
  // Real browsers pair Sec-Fetch-Mode with Sec-Fetch-Dest / Sec-Fetch-Site; Node's undici fetch
  // injects a bare `Sec-Fetch-Mode: cors` header even on plain GET probes.
  if (fetchMode && fetchMode !== 'navigate' && (fetchDest || fetchSite)) return false;

  const accept = firstHeaderString(req.headers.accept);
  const acceptsHtml = EXPLICIT_HTML_ACCEPT_RE.test(accept);
  if (EXPLICIT_JSON_ACCEPT_RE.test(accept) && !acceptsHtml && !WILDCARD_ACCEPT_RE.test(accept)) {
    return false;
  }

  return url.searchParams.get('standalone') === '1' || acceptsHtml;
}

/**
 * Self-contained HTML password sign-in gate for unauthenticated browser navigations
 * to deliverable links when `requireAuth: true`. Never reflects raw URLs or file paths.
 */
export function renderDeliverableSignInGate(): { csp: string; buffer: Buffer } {
  const nonce = randomBytes(18).toString('base64');
  const csp =
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`;
  const html = String.raw`<!doctype html><html lang="zh"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录以查看交付物 · Leaf Agent</title>
<style nonce="${nonce}">
:root{color-scheme:light dark;--bg:#f6f6f4;--card:#fff;--ink:#1b1b1a;--muted:#5c5c58;--well:#f6f6f4;--edge:rgba(24,24,20,.16);--accent:#176444;--accent-hover:#125137;--danger:#b42318;--danger-bg:rgba(180,35,24,.08)}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#161615;--card:#1f1f1e;--ink:#ededeb;--muted:#a4a49e;--well:#191918;--edge:rgba(255,255,255,.16);--accent:#1f7a53;--accent-hover:#258d60;--danger:#f97066;--danger-bg:rgba(249,112,102,.12)}}
:root[data-theme="dark"]{color-scheme:dark;--bg:#161615;--card:#1f1f1e;--ink:#ededeb;--muted:#a4a49e;--well:#191918;--edge:rgba(255,255,255,.16);--accent:#1f7a53;--accent-hover:#258d60;--danger:#f97066;--danger-bg:rgba(249,112,102,.12)}
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:20px;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{width:min(400px,100%);padding:28px 24px;border-radius:14px;background:var(--card);border:1px solid var(--edge);box-shadow:0 12px 32px rgba(0,0,0,.08)}
h1{margin:0 0 8px;font-size:19px;line-height:1.3;font-weight:650}
p.desc{margin:0 0 20px;color:var(--muted);font-size:14px}
form{display:flex;flex-direction:column;gap:12px}
label{font-size:13px;font-weight:500;color:var(--muted)}
input{width:100%;padding:10px 12px;border-radius:8px;border:1px solid var(--edge);background:var(--well);color:var(--ink);font:16px/1.4 inherit}
input:focus{outline:2px solid var(--accent);outline-offset:1px;border-color:var(--accent)}
button{margin-top:4px;padding:10px 14px;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:#fff;font:15px/1.4 inherit;font-weight:600;cursor:pointer}
button:hover:enabled{background:var(--accent-hover)}
button:disabled{opacity:.65;cursor:default}
p[role="alert"]{margin:4px 0 0;padding:8px 10px;border-radius:8px;background:var(--danger-bg);color:var(--danger);font-size:13px}
</style>
<main>
<h1>需要登录后查看交付物</h1>
<p class="desc">请输入工作台访问口令，验证通过后将自动回到当前交付物页面。</p>
<form id="signin-form" novalidate>
<input type="text" name="username" autocomplete="username" value="leaf" tabindex="-1" aria-hidden="true" style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none">
<label for="passphrase">访问口令</label>
<input id="passphrase" name="passphrase" type="password" autocomplete="current-password" placeholder="请输入访问口令" required autofocus>
<button id="submit-btn" type="submit">登录并查看</button>
<p id="error-msg" role="alert" hidden></p>
</form>
</main>
<script nonce="${nonce}">
(function(){
  try{
    var pref=localStorage.getItem('leaf.theme');
    if(pref==='light'||pref==='dark')document.documentElement.setAttribute('data-theme',pref);
  }catch{}
  var form=document.getElementById('signin-form');
  var input=document.getElementById('passphrase');
  var btn=document.getElementById('submit-btn');
  var errEl=document.getElementById('error-msg');
  var api='/api/deliverables/';
  var idx=location.pathname.lastIndexOf(api);
  var mount=idx>=0?location.pathname.slice(0,idx):'';
  function showError(msg){
    errEl.textContent=msg;
    errEl.hidden=false;
  }
  function clearError(){
    errEl.textContent='';
    errEl.hidden=true;
  }
  form.addEventListener('submit',async function(ev){
    ev.preventDefault();
    clearError();
    var passphrase=(input.value||'').trim();
    if(!passphrase){
      showError('请输入访问口令');
      input.focus();
      return;
    }
    btn.disabled=true;
    btn.textContent='正在验证…';
    try{
      var res=await fetch(location.origin+mount+'/api/session',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({passphrase:passphrase}),
        credentials:'same-origin',
        redirect:'error',
      });
      var data={};
      try{data=await res.json();}catch{}
      if(res.ok&&data.ok!==false){
        location.reload();
        return;
      }
      showError(typeof data.error==='string'&&data.error.trim()?data.error.trim():'登录失败，请检查访问口令后重试');
      btn.disabled=false;
      btn.textContent='登录并查看';
      input.focus();
      input.select();
    }catch{
      showError('无法连接到服务，请稍后重试');
      btn.disabled=false;
      btn.textContent='登录并查看';
    }
  });
})();
</script></html>`;
  return { csp, buffer: Buffer.from(html, 'utf8') };
}

export function sendDeliverableSignInGate(res: ServerResponse, method: string): void {
  const { csp, buffer } = renderDeliverableSignInGate();
  res.writeHead(401, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    Vary: 'Accept',
    'Content-Security-Policy': csp,
    'Content-Length': buffer.byteLength,
  });
  res.end(method === 'HEAD' ? undefined : buffer);
}

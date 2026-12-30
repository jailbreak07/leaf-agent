/**
 * Single-source-of-truth standalone fallback tokens & zero-specificity (`:where(...)`)
 * semantic base rules shared between Gateway `/api/deliverables/.../page` and Console
 * `artifact-host-inject.ts`.
 *
 * Pure zero-dependency TypeScript (browser- and Node-safe).
 */

/** Use the brighter ink for standalone reading until the host supplies its live palette.
 * :where() keeps the skin qualifier from outranking the bridge's :root[data-theme]. */
const estuaryDark = `--sheet:rgb(29 31 31);--bg:rgb(20 23 23);--well:rgb(24 26 26);--bubble:rgb(35 43 41);--selected:rgb(34 48 45);
--rule:rgb(48 54 53);--edge:rgb(70 82 79);--input-surface:var(--well);
--strong:rgb(237 241 240);--ink:rgb(219 225 223);--ink-2:rgb(181 190 187);--muted:rgb(154 164 161);--faint:rgb(141 151 148);
--tone-base:var(--bg);--tone-fill:16%;--tone-border:40%;
--accent:rgb(128 198 175);--accent-ink:rgb(21 40 32);--sig-hover:rgb(149 210 189);
--ok:rgb(142 196 171);--warn:rgb(217 174 115);--danger:rgb(237 160 141);--info:rgb(163 182 215)`;
const linenDark = `--sheet:rgb(28 27 25);--bg:rgb(21 20 19);--well:rgb(24 23 21);--bubble:rgb(37 35 31);--selected:rgb(40 38 34);
--rule:rgb(51 49 45);--edge:rgb(74 71 64);--strong:rgb(240 237 230);--ink:rgb(230 226 218);--ink-2:rgb(189 186 179);--muted:rgb(161 158 151);--faint:rgb(147 143 135);
--tone-base:var(--bg);--tone-fill:16%;--tone-border:40%;
--accent:rgb(133 200 177);--accent-ink:rgb(22 38 31);--sig-hover:rgb(154 212 191);
--ok:rgb(142 196 171);--warn:rgb(223 179 116);--danger:rgb(238 161 142);--info:rgb(163 182 215)`;
const slateDark = `--sheet:rgb(26 27 30);--bg:rgb(19 20 22);--well:rgb(22 23 26);--bubble:rgb(34 36 42);--selected:rgb(37 40 48);
--rule:rgb(48 50 56);--edge:rgb(69 72 80);--strong:rgb(240 241 244);--ink:rgb(229 231 235);--ink-2:rgb(184 186 193);--muted:rgb(157 160 168);--faint:rgb(143 147 155);
--tone-base:var(--bg);--tone-fill:16%;--tone-border:40%;
--accent:rgb(130 199 176);--accent-ink:rgb(20 38 31);--sig-hover:rgb(151 211 191);
--ok:rgb(142 196 171);--warn:rgb(223 179 116);--danger:rgb(238 161 142);--info:rgb(163 182 215)`;
const irisDark = `--sheet:rgb(32 37 48);--bg:rgb(23 26 33);--well:rgb(27 32 42);--bubble:rgb(42 51 71);--selected:rgb(52 63 91);
--rule:rgb(49 55 69);--edge:rgb(68 79 96);--strong:rgb(237 241 250);--ink:rgb(221 227 240);--ink-2:rgb(189 198 217);--muted:rgb(172 182 202);--faint:rgb(161 172 194);
--tone-base:var(--bg);--tone-fill:16%;--tone-border:40%;
--accent:rgb(158 177 236);--accent-ink:rgb(26 33 65);--sig-hover:rgb(175 192 245);
--ok:rgb(144 201 176);--warn:rgb(224 179 114);--danger:rgb(239 160 143);--info:rgb(163 182 215)`;

export const DELIVERABLE_FALLBACK_TOKENS = `:root{color-scheme:light dark;
--sheet:rgb(252 252 252);--bg:rgb(242 245 243);--well:rgb(247 249 248);--bubble:rgb(236 243 239);--selected:rgb(227 238 233);
--rule:rgb(225 231 228);--edge:rgb(191 202 198);--card-edge:var(--rule);--input-edge:var(--edge);--input-surface:var(--sheet);
--strong:rgb(18 28 25);--ink:rgb(28 35 33);--ink-2:rgb(60 71 68);--muted:rgb(78 90 87);--faint:rgb(90 102 99);--placeholder:var(--muted);
--accent:rgb(5 105 87);--accent-ink:rgb(246 251 248);--sig-hover:rgb(5 90 75);--focus:var(--accent);--link:var(--accent);
--ok:rgb(32 105 82);--warn:rgb(133 77 18);--danger:rgb(164 57 38);--info:rgb(53 82 138);--live:var(--info);
--sig:var(--accent);--sig-ink:var(--accent-ink);--code-surface:var(--well);--code-ink:var(--ink-2);
--hover:color-mix(in srgb,var(--ink) 6%,transparent);--active:color-mix(in srgb,var(--ink) 10%,transparent);
--tone-base:var(--sheet);--tone-fill:10%;--tone-border:34%;--accent-surface:color-mix(in oklch,var(--accent) 10%,var(--sheet));--accent-edge:color-mix(in oklch,var(--accent) 55%,var(--sheet));
${['ok', 'warn', 'danger', 'live', 'info'].map(t => `--${t}-ink:var(--${t});--${t}-surface:color-mix(in oklch,var(--${t}) var(--tone-fill),var(--tone-base));--${t}-edge:color-mix(in oklch,var(--${t}) var(--tone-border),var(--tone-base));`).join('')}
--radius-sm:7px;--radius-md:12px;--radius-pill:999px;
--font-ui:-apple-system,BlinkMacSystemFont,"Segoe UI Variable","Segoe UI","PingFang SC","Microsoft YaHei","Noto Sans","Liberation Sans","Noto Sans CJK SC","Noto Sans SC",system-ui,sans-serif;
--font-mono:ui-monospace,"SF Mono",Menlo,Consolas,"DejaVu Sans Mono",monospace}
:where([data-skin="linen"]):root{--sheet:rgb(252 251 247);--bg:rgb(242 239 233);--well:rgb(247 245 240);--bubble:rgb(239 236 228);--selected:rgb(232 228 218);
--rule:rgb(227 223 214);--edge:rgb(202 195 182);--strong:rgb(23 21 18);--ink:rgb(31 30 27);--ink-2:rgb(68 65 59);--muted:rgb(89 84 76);--faint:rgb(100 95 86);
--accent:rgb(11 105 86);--accent-ink:rgb(251 249 245);--sig-hover:rgb(8 89 73);
--ok:rgb(32 105 82);--warn:rgb(133 77 18);--danger:rgb(164 57 38);--info:rgb(53 82 138);--live:rgb(53 82 138)}
:where([data-skin="slate"]):root{--sheet:rgb(255 255 255);--bg:rgb(243 244 246);--well:rgb(248 249 250);--bubble:rgb(239 241 244);--selected:rgb(231 234 240);
--rule:rgb(226 229 233);--edge:rgb(196 200 207);--strong:rgb(15 16 18);--ink:rgb(24 25 27);--ink-2:rgb(65 69 75);--muted:rgb(84 88 96);--faint:rgb(94 98 106);
--accent:rgb(9 104 86);--accent-ink:rgb(250 252 251);--sig-hover:rgb(7 88 73);
--ok:rgb(31 105 82);--warn:rgb(133 77 18);--danger:rgb(164 57 38);--info:rgb(52 82 140);--live:rgb(52 82 140)}
:where([data-skin="iris"]):root{--sheet:rgb(252 252 253);--bg:rgb(239 241 246);--well:rgb(245 246 249);--bubble:rgb(231 235 246);--selected:rgb(220 227 247);
--rule:rgb(223 227 234);--edge:rgb(198 202 215);--strong:rgb(28 39 66);--ink:rgb(48 57 76);--ink-2:rgb(67 77 100);--muted:rgb(81 89 109);--faint:rgb(89 95 116);
--accent:rgb(58 81 174);--accent-ink:rgb(250 250 255);--sig-hover:rgb(48 71 153);
--ok:rgb(30 113 87);--warn:rgb(135 80 17);--danger:rgb(166 63 57);--info:rgb(55 84 128);--live:rgb(54 86 147)}
:root[data-theme="light"]{color-scheme:light}
:root[data-theme="dark"]{color-scheme:dark;${estuaryDark}}
:where([data-skin="linen"]):root[data-theme="dark"]{${linenDark}}
:where([data-skin="slate"]):root[data-theme="dark"]{${slateDark}}
:where([data-skin="iris"]):root[data-theme="dark"]{${irisDark}}
@media (prefers-color-scheme:dark){
:root:not([data-theme="light"]){color-scheme:dark;${estuaryDark}}
:where([data-skin="linen"]):root:not([data-theme="light"]){${linenDark}}
:where([data-skin="slate"]):root:not([data-theme="light"]){${slateDark}}
:where([data-skin="iris"]):root:not([data-theme="light"]){${irisDark}}}`;

/**
 * Even a layered :where() color beats inheritance. Keep prose on the parent's
 * palette and tint its surfaces with currentColor so local themes stay readable.
 */
export const DELIVERABLE_BASE_RULES = `:where(*,*::before,*::after){box-sizing:border-box}
:where(html){background:var(--sheet);color:var(--ink);font-family:var(--font-ui);font-size:14px;line-height:1.6;-webkit-text-size-adjust:100%}
:where(body){margin:0;background:var(--sheet);color:var(--ink)}
:where(img,svg,canvas){max-width:100%;height:auto}
:where(h1,h2,h3){line-height:1.3;font-weight:600;color:var(--strong,var(--ink));text-wrap:balance;margin:1.2em 0 .5em}
:where(h1){font-size:20px}:where(h2){font-size:16px}:where(h3){font-size:14px}
:where(p){margin:.5em 0}
:where(ul,ol){margin:.5em 0;padding-inline-start:1.4em}
:where(a){color:inherit;text-decoration:underline;text-underline-offset:3px;text-decoration-color:color-mix(in srgb,currentColor 60%,transparent)}
:where(table){width:100%;border-collapse:collapse;color:inherit;font-variant-numeric:tabular-nums;margin:.75em 0}
@media screen{
:where(.leaf-table-scroll){display:block;max-width:100%;overflow-x:auto;overscroll-behavior-inline:contain}
:where(.leaf-table-scroll>table){width:max-content;min-width:100%;max-width:none}}
:where(th,td){border-bottom:1px solid color-mix(in srgb,currentColor 14%,transparent);padding:8px 10px;text-align:start;vertical-align:top}
:where(th){font-weight:500;font-size:13px;background:color-mix(in srgb,currentColor 4%,transparent)}
:where(caption){font-weight:500;text-align:start;padding-block:0 6px}
:where(details){border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:var(--radius-sm,7px);padding:0 12px;margin:.75em 0}
:where(summary){cursor:pointer;font-weight:500;padding-block:8px}
:where(details[open]){padding-bottom:8px}
:where(details[open]>summary){border-bottom:1px solid color-mix(in srgb,currentColor 12%,transparent);margin-bottom:8px}
:where(label){font-size:13px}
:where(input:not([type="checkbox"],[type="radio"],[type="range"],[type="color"],[type="file"],[type="button"],[type="submit"],[type="reset"],[type="hidden"]),textarea,select){font:inherit;color:var(--ink);background:var(--input-surface,var(--sheet));border:1px solid var(--input-edge,var(--edge));border-radius:var(--radius-sm,7px);padding:5px 9px}
:where(select,option){font-family:var(--font-ui)}
:where(input[type="checkbox"],input[type="radio"]){accent-color:var(--accent);cursor:pointer}
:where(input::placeholder,textarea::placeholder){color:var(--placeholder,var(--muted))}
:where(button){font:inherit;font-size:13px;font-weight:500;color:var(--ink);background:var(--well);border:1px solid var(--rule);border-radius:var(--radius-sm,7px);padding:5px 12px;cursor:pointer}
:where([data-leaf-choice]){cursor:pointer;border:1px solid var(--rule);background:var(--well);border-radius:var(--radius-md);padding:10px 14px;text-align:start}
:where([data-leaf-choice][data-leaf-badge])::after{content:attr(data-leaf-badge);color:var(--ok-ink);font-size:12px;margin-inline-start:8px}
:where([data-leaf-tabs]){display:flex;gap:3px;overflow:auto;padding:3px;border-radius:var(--radius-md);background:var(--well)}
:where([role="tab"],[data-leaf-tabs] [data-tab]){cursor:pointer;white-space:nowrap;padding:5px 12px;border:1px solid transparent;border-radius:var(--radius-sm);background:transparent;color:var(--muted);font-weight:400}
:where(button:enabled:hover,[role="tab"]:hover,[data-leaf-choice]:hover){background:var(--hover)}
:where([role="tab"][aria-selected="true"],[data-leaf-tabs] [aria-selected="true"],[data-leaf-choice][aria-pressed="true"],button[aria-pressed="true"]){background:var(--selected);border-color:transparent;color:var(--ink);font-weight:500}
:where(button:disabled,[role="tab"][aria-disabled="true"]){opacity:.5;cursor:not-allowed}
:where(input,textarea,select,button,summary,a,[role="tab"],[data-leaf-choice]):focus-visible{outline:2px solid var(--focus,var(--accent));outline-offset:1px}
:where(hr){color:inherit;border:0;height:1px;background:color-mix(in srgb,currentColor 14%,transparent);margin:1.5em 0}
:where(code,pre){font-family:var(--font-mono)}
:where(code:not(pre code),pre){background:color-mix(in srgb,currentColor 6%,transparent)}
:where(code:not(pre code)){font-size:.9em;overflow-wrap:anywhere;border-radius:4px;padding:.08em .3em}
:where(pre){font-size:12.5px;line-height:1.65;tab-size:4;margin:.75em 0;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:var(--radius-sm,7px);padding:12px 14px;overflow:auto}
:where(blockquote){margin:.75em 0;padding:10px 14px;border:1px solid color-mix(in srgb,currentColor 12%,transparent);border-radius:var(--radius-sm);background:color-mix(in srgb,currentColor 4%,transparent)}
:where(blockquote>:first-child){margin-top:0}
:where(blockquote>:last-child){margin-bottom:0}
:where(input[type="range"]){accent-color:var(--accent);cursor:pointer}
:where(.leaf-svg-neutral){fill:var(--well);stroke:var(--edge);stroke-width:.75}
:where(.leaf-svg-accent){fill:var(--accent-surface);stroke:var(--accent);stroke-width:.9}
:where(.leaf-svg-ok){fill:var(--ok-surface);stroke:var(--ok);stroke-width:.85}
:where(.leaf-svg-info){fill:var(--info-surface);stroke:var(--info);stroke-width:.85}
:where(.leaf-svg-warn){fill:var(--warn-surface);stroke:var(--warn);stroke-width:.85}
:where(.leaf-svg-danger){fill:var(--danger-surface);stroke:var(--danger);stroke-width:.85}
:where(.leaf-svg-title){fill:var(--ink);font-size:12.5px;font-weight:500}
:where(.leaf-svg-sub){fill:var(--muted);font-size:11px;font-weight:400}
:where(.leaf-svg-label){fill:var(--muted);font-size:10.5px;font-weight:400}
:where(.leaf-svg-edge){fill:none;stroke:var(--muted);stroke-width:.9}
:where(.leaf-svg-accent-ink){fill:var(--accent)}
:where(.leaf-svg-ok-ink){fill:var(--ok-ink)}
:where(.leaf-svg-info-ink){fill:var(--info-ink)}
:where(.leaf-svg-warn-ink){fill:var(--warn-ink)}
:where(.leaf-svg-danger-ink){fill:var(--danger-ink)}
:where(.leaf-metrics){display:grid;grid-template-columns:repeat(auto-fit,minmax(min(150px,100%),1fr));gap:10px;margin:0 0 18px}
:where(.leaf-metric){background:var(--well);border:0;border-radius:var(--radius-sm,7px);padding:11px 13px}
:where(.leaf-metric-label){font-size:12px;font-weight:400;color:var(--muted);line-height:1.35;margin:0 0 3px}
:where(.leaf-metric-value){font-size:22px;font-weight:500;color:var(--ink);line-height:1.2;font-variant-numeric:tabular-nums;margin:0}
:where(.leaf-metric-sub){font-size:12px;font-weight:400;color:var(--faint,var(--muted));line-height:1.4;margin:3px 0 0}
:where(html[data-leaf-embedded="1"]){background:var(--sheet)}
:where(html[data-leaf-embedded="1"] body){background:var(--sheet);box-shadow:none}
:where(a.leaf-issue-ref){display:inline-flex;align-items:baseline;gap:4px;margin:0 1px;padding:0 5px;border-radius:5px;border:1px solid var(--rule);background:var(--well);color:var(--ink);font-family:var(--font-mono);font-size:.86em;font-weight:500;line-height:1.35;text-decoration:none;white-space:nowrap;cursor:pointer}
:where(a.leaf-issue-ref:hover){border-color:var(--edge);background:var(--hover)}`;

/** Layered stylesheet combining fallback tokens and zero-specificity base rules. */
export const DELIVERABLE_ARTIFACT_BASE_CSS = `\n@layer leaf-base {\n${DELIVERABLE_FALLBACK_TOKENS}\n${DELIVERABLE_BASE_RULES}\n}\n`;

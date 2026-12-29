import { Marked } from 'marked';

function escape(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

// The HTML frame runs the bridge. A Markdown source must not supply script,
// HTML attributes or executable URL schemes to that document.
function safeLink(href: string) {
  return !/[\x00-\x20\\]/.test(href) && !href.startsWith('//') &&
    (!/^[^/?#]*:/.test(href) || /^https?:\/\//i.test(href));
}

const markdown = new Marked({
  gfm: true,
  renderer: {
    html: ({ text }) => escape(text),
    link({ tokens, href }) {
      const label = this.parser.parseInline(tokens);
      return safeLink(href) ? `<a href="${escape(href)}">${label}</a>` : label;
    },
    image({ text, href }) {
      return safeLink(href) ? `<img src="${escape(href)}" alt="${escape(text)}">` : escape(text);
    },
  },
});

export function markdownPage(text: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{margin:auto;max-width:48rem;padding:clamp(1rem,4vw,3rem);font:15px/1.7 var(--font-ui,-apple-system,BlinkMacSystemFont,"Segoe UI Variable","Segoe UI","PingFang SC","Microsoft YaHei","Noto Sans CJK SC",system-ui,sans-serif);overflow-wrap:anywhere;color:var(--ink);background:var(--sheet)}
h1,h2,h3,h4{line-height:1.35;margin:1.6em 0 .6em}main>:first-child{margin-top:0}
blockquote{margin-inline:0;padding:.65em 1em;border-block:1px solid var(--rule);background:color-mix(in srgb,var(--well) 58%,var(--sheet));color:var(--ink-2)}
ul:has(>li>input[type="checkbox"]),ul:has(>li>input[type="checkbox"]) li{list-style:none}
ul:has(>li>input[type="checkbox"]){padding-inline-start:.25em}
code,pre{font: .9em/1.6 ui-monospace,monospace;background:var(--well);border-radius:.4em}
pre{box-sizing:border-box;max-width:100%;overflow:auto;padding:1em}pre code{display:block;min-width:max-content;font-size:inherit}img{max-width:100%}
table{width:100%;border-collapse:collapse;font-size:.92em}
td,th{min-width:5em;text-align:left;border-bottom:1px solid var(--rule);padding:.5em .8em}
th{background:var(--well);white-space:nowrap}
</style></head><body><main>${markdown.parse(text, { async: false })}</main></body></html>`;
}

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { BRIDGE_RUNTIME, DELIVERABLE_ARTIFACT_BASE_CSS } from '../src/index.ts';
import { closeBrowserWithTimeout, isLocalChromiumAvailable, launchLocalChromium } from '../../../scripts/lib/playwright-resolver.ts';

type ListenerEntry = { fn: (ev: Record<string, unknown>) => void; capture: boolean };

class FakeNode {
  nodeType: number;
  tagName?: string;
  parentNode: FakeNode | null = null;
  firstChild: FakeNode | null = null;
  nextSibling: FakeNode | null = null;
  nodeValue: string | null = null;
  textContent = '';
  style: Record<string, unknown> = {
    setProperty(k: string, v: string) {
      (this as Record<string, unknown>)[k] = v;
    },
  };
  private attrs = new Map<string, string>();
  listeners = new Map<string, ListenerEntry[]>();
  onclick?: (ev: Record<string, unknown>) => void;

  constructor(nodeType: number, tagName?: string) {
    this.nodeType = nodeType;
    this.tagName = tagName;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  appendChild<T extends FakeNode>(child: T): T {
    child.parentNode = this;
    child.nextSibling = null;
    if (!this.firstChild) {
      this.firstChild = child;
    } else {
      let cur = this.firstChild;
      while (cur.nextSibling) cur = cur.nextSibling;
      cur.nextSibling = child;
    }
    return child;
  }
  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void, opts?: unknown): void {
    const capture = opts === true || (Boolean(opts) && typeof opts === 'object' && (opts as { capture?: boolean }).capture === true);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (ev: Record<string, unknown>) => void, opts?: unknown): void {
    const capture = opts === true || (Boolean(opts) && typeof opts === 'object' && (opts as { capture?: boolean }).capture === true);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((e) => e.fn === fn && e.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }
}

function mountBridgeEnv(baseURI: string, locationHref = 'about:srcdoc', autoConnect = true) {
  const posted: Array<Record<string, unknown>> = [];
  const doc = new FakeNode(9, '#document') as FakeNode & {
    baseURI: string;
    readyState: string;
    documentElement: FakeNode;
    body: FakeNode;
    activeElement: FakeNode | null;
    createElement: (tag: string) => FakeNode;
    createTextNode: (t: string) => FakeNode;
    createDocumentFragment: () => FakeNode;
  };
  const root = new FakeNode(1, 'HTML');
  const body = new FakeNode(1, 'BODY');
  doc.appendChild(root);
  root.appendChild(body);
  doc.baseURI = baseURI;
  doc.readyState = 'complete';
  doc.documentElement = root;
  doc.body = body;
  doc.activeElement = body;
  doc.createElement = (tag: string) => new FakeNode(1, tag.toUpperCase());
  doc.createTextNode = (t: string) => {
    const n = new FakeNode(3);
    n.nodeValue = t;
    return n;
  };
  doc.createDocumentFragment = () => new FakeNode(11);

  const parent = {
    postMessage(msg: Record<string, unknown>) {
      posted.push(structuredClone(msg));
    },
  };
  const winListeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>();
  let selection: {
    isCollapsed: boolean;
    rangeCount: number;
    toString: () => string;
    getRangeAt: () => { getBoundingClientRect: () => { top: number; bottom: number; left: number; right: number; height: number } };
    removeAllRanges: () => void;
  } | null = null;
  const win: Record<string, unknown> = {
    parent,
    location: { href: locationHref },
    scrollY: 0,
    scrollTo() {},
    innerHeight: 640,
    innerWidth: 960,
    focus() {},
    getSelection() { return selection; },
    addEventListener(type: string, fn: (ev: Record<string, unknown>) => void) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
  };

  const timers: Array<() => void> = [];
  const highlights = new Map<string, Set<{ start: number; end: number }>>();
  vm.runInNewContext(BRIDGE_RUNTIME, {
    CSS: { highlights },
    Highlight: Set,
    NodeFilter: { SHOW_TEXT: 4 },
    window: win,
    document: doc,
    navigator: { userActivation: { isActive: true } },
    URL,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout(fn: () => void) {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout() {},
  });

  const receive = (data: Record<string, unknown>) => {
    for (const fn of winListeners.get('message') ?? []) fn({ source: parent, data });
  };
  const connect = () => receive({ leaf: 'challenge', key: 'k-bridge', cap: 'v2.exp.l.mac' });
  const setSelection = (text: string, node?: FakeNode, start = 0) => {
    let value = text;
    selection = {
      isCollapsed: false,
      rangeCount: 1,
      toString: () => value,
      getRangeAt: () => ({
        getBoundingClientRect: () => ({ top: 100, bottom: 120, left: 20, right: 180, height: 20 }),
        cloneRange: () => node && ({
          startContainer: node, endContainer: node, startOffset: start, endOffset: start + text.length,
          intersectsNode: (other: FakeNode) => other === node,
        }),
      }),
      removeAllRanges: () => { value = ''; if (selection) { selection.isCollapsed = true; selection.rangeCount = 0; } },
    };
  };
  const dispatchDocumentEvent = (type: string) => {
    for (const entry of doc.listeners.get(type) ?? []) entry.fn({});
  };
  const resize = (width: number) => {
    win.innerWidth = width;
    for (const fn of winListeners.get('resize') ?? []) fn({});
  };
  if (autoConnect) connect();
  posted.length = 0;

  function click(target: FakeNode, extra?: Partial<{ button: number; altKey: boolean }>) {
    const path: FakeNode[] = [];
    for (let cur: FakeNode | null = target; cur; cur = cur.parentNode) path.push(cur);
    const chain = [...path].reverse(); // doc -> ... -> target
    let stopped = false;
    let immediateStopped = false;
    const ev: Record<string, unknown> = {
      target,
      button: extra?.button ?? 0,
      altKey: extra?.altKey ?? false,
      defaultPrevented: false,
      preventDefault() {
        ev.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
      stopImmediatePropagation() {
        stopped = true;
        immediateStopped = true;
      },
    };
    for (const node of chain) {
      const entries = [...(node.listeners.get('click') ?? [])].filter((e) => e.capture);
      for (const entry of entries) {
        entry.fn(ev);
        if (immediateStopped) break;
      }
      if (stopped) break;
    }
    if (!stopped) {
      for (const node of path) {
        if (typeof node.onclick === 'function') {
          node.onclick(ev);
          if (immediateStopped) break;
        }
        const entries = [...(node.listeners.get('click') ?? [])].filter((e) => !e.capture);
        for (const entry of entries) {
          entry.fn(ev);
          if (immediateStopped) break;
        }
        if (stopped) break;
      }
    }
    for (const fn of timers.splice(0)) fn();
    return ev;
  }

  const bridge = win.leafBridge as {
    getPageState(): Promise<{ ok: boolean; revision: number; state: unknown }>;
    setPageState(state: unknown, opts?: { expectedRevision?: number }): Promise<{ ok: boolean; revision?: number; conflict?: boolean; state?: unknown }>;
    openLink: (u: string) => boolean;
    openRef: (r: string) => boolean;
  };
  return { doc, body, highlights, posted, bridge, click, connect, receive, timers, setSelection, dispatchDocumentEvent, resize };
}

it('updates one host layer, preserves local theme choices and rejects unsafe token declarations', () => {
  const { doc, receive } = mountBridgeEnv('https://gateway.test/', 'about:srcdoc', false);
  const root = doc.documentElement;
  root.setAttribute('data-theme', 'dark');
  const tokens = {
    '--sheet': 'rgb(12 34 56)', '--font-ui': '"System UI", sans-serif',
    '--ink': 'red;}body{', '--rule': 'url(x)', '--bg': 'red !important',
    '--long': 'a'.repeat(401), '--escape': '</style>', '--comment': '/*', 'bad name': 'x',
  };
  receive({ leaf: 'challenge', key: 'k', theme: 'light', tokens });
  assert.equal(root.getAttribute('data-theme'), 'dark');
  assert.equal(root.style['--sheet'], undefined);
  assert.equal(root.style.colorScheme, undefined);
  const style = doc.body.nextSibling!;
  assert.equal(style.tagName, 'STYLE');
  assert.equal(style.getAttribute('data-leaf-host-tokens'), '1');
  assert.equal(style.textContent, '@layer leaf-base { :root[data-theme="light"] { color-scheme: light; --sheet: rgb(12 34 56); --font-ui: "System UI", sans-serif; } }');
  const theme = (value: string) => receive({ leaf: 'theme', key: 'k', theme: value, tokens: { '--bg': 'blue' } });
  theme('light');
  assert.equal(root.getAttribute('data-theme'), 'dark');
  root.setAttribute('data-theme', 'light');
  theme('dark');
  assert.equal(root.getAttribute('data-theme'), 'dark');
  assert.equal(style.nextSibling, null);
  assert.equal(style.textContent, '@layer leaf-base { :root[data-theme="dark"] { color-scheme: dark; --bg: blue; } }');
  root.setAttribute('data-theme', 'light');
  theme('dark');
  assert.equal(root.getAttribute('data-theme'), 'light');
});

it('Chromium gives unlayered author colors precedence while live host colors override dark fallbacks', async t => {
  const chromium = isLocalChromiumAvailable();
  if (!chromium.available) return t.skip(chromium.reason);
  const { browser } = await launchLocalChromium();
  t.after(() => closeBrowserWithTimeout(browser));
  const page = await browser.newPage({ colorScheme: 'dark' });
  await page.setContent(`<style>${DELIVERABLE_ARTIFACT_BASE_CSS}</style><script>${BRIDGE_RUNTIME}</script>
    <style>:root { --bg: ivory } :root[data-theme="dark"] { --ink: snow; --bg: navy; color-scheme: only dark }</style>`);
  const apply = (theme: string, sheet: string) => page.evaluate(([theme, sheet]: string[]) => {
    const root = document.documentElement;
    window.dispatchEvent(new MessageEvent('message', { source: window.parent, data: {
      leaf: root.hasAttribute('data-leaf-embedded') ? 'theme' : 'challenge', key: 'k', theme,
      tokens: { '--sheet': sheet, '--bg': 'white', '--ink': 'black' },
    } }));
    const style = getComputedStyle(root);
    return ['--bg', '--ink', '--sheet', 'color-scheme'].map(name => style.getPropertyValue(name).trim());
  }, [theme, sheet]);
  assert.deepEqual(await apply('light', 'beige'), ['ivory', 'black', 'beige', 'light']);
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  assert.deepEqual((await apply('light', 'azure')).slice(0, 2), ['navy', 'snow']);
  assert.deepEqual(await apply('dark', 'gray'), ['navy', 'snow', 'gray', 'dark only']);
  assert.deepEqual(await apply('dark', 'teal'), ['navy', 'snow', 'teal', 'dark only']);
  assert.deepEqual(await apply('light', 'azure'), ['ivory', 'black', 'azure', 'light']);
  assert.equal(await page.locator('head style[data-leaf-host-tokens="1"]').count(), 1);
});

it('defers theme-driven canvas redraws while a retained iframe is hidden, without deferring read-only mode', async t => {
  const chromium = isLocalChromiumAvailable();
  if (!chromium.available) return t.skip(chromium.reason);
  const { browser } = await launchLocalChromium();
  t.after(() => closeBrowserWithTimeout(browser));
  const page = await browser.newPage();
  await page.setContent('<iframe sandbox="allow-scripts"></iframe>');
  await page.locator('iframe').evaluate((frame: HTMLIFrameElement, runtime: string) => {
    frame.srcdoc = `<!doctype html><script>${runtime}</script><canvas style="width:160px"></canvas>
      <script>
        const canvas = document.querySelector("canvas");
        new MutationObserver(() => canvas.width = canvas.clientWidth)
          .observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      </script>`;
  }, BRIDGE_RUNTIME);
  const canvas = page.frameLocator('iframe').locator('canvas');
  const send = (theme: string, readOnly: boolean) => page.locator('iframe').evaluate(
    (frame: HTMLIFrameElement, data: object) => frame.contentWindow!.postMessage(data, '*'),
    { leaf: readOnly ? 'theme' : 'challenge', key: 'k', theme, readOnly },
  );
  await canvas.waitFor();
  await send('light', false);
  await page.frameLocator('iframe').locator('html[data-theme="light"]').waitFor();
  await page.locator('iframe').evaluate((frame: HTMLIFrameElement) => { frame.hidden = true; });
  await send('dark', true);
  const child = page.frames()[1]!;
  await child.waitForFunction(() => {
    const bridge = (window as Window & { leafBridge: { isConnected(): boolean } }).leafBridge;
    return !bridge.isConnected();
  }, null, { polling: 20 });
  assert.equal(await canvas.evaluate((node: HTMLCanvasElement) => node.width), 160);
  await page.locator('iframe').evaluate((frame: HTMLIFrameElement) => { frame.hidden = false; });
  await page.frameLocator('iframe').locator('html[data-theme="dark"]').waitFor();
  assert.equal(await canvas.evaluate((node: HTMLCanvasElement) => node.width), 160);
});

it('Chromium keeps prose and code on the local palette under the opposite host theme', async t => {
  const chromium = isLocalChromiumAvailable();
  if (!chromium.available) return t.skip(chromium.reason);
  const { browser } = await launchLocalChromium();
  t.after(() => closeBrowserWithTimeout(browser));
  const page = await browser.newPage();
  const content = `<h1>Title</h1><h2>Section</h2><h3>Topic</h3><h4>Subtopic</h4><h5>Minor</h5><h6>Note</h6>
    <p>Text <strong>Strong</strong> <a href="#link">link</a> <code>inline</code></p><pre><code>block</code></pre>
    <ul><li><ol><li>Item</li></ol></li></ul><label>Label</label><hr>
    <table><caption>Caption</caption><tr><th>Heading</th><td>Cell</td></tr></table><details><summary>More</summary></details>
    <blockquote><p>Quote</p></blockquote>`;
  await page.setContent(`<!doctype html><style>${DELIVERABLE_ARTIFACT_BASE_CSS}</style>
    <script>${BRIDGE_RUNTIME}</script><main>${content}</main><section>${content}</section>`);
  for (const theme of ['light', 'dark']) {
    const samples = await page.evaluate((theme: string) => {
      const dark = theme === 'dark';
      const sheet = dark ? '#191918' : '#fff';
      const strong = dark ? '#edf1f0' : '#121c19';
      window.dispatchEvent(new MessageEvent('message', { source: window.parent, data: {
        leaf: dark ? 'theme' : 'challenge', key: 'k', theme,
        tokens: { '--sheet': sheet, '--code-surface': sheet, '--strong': strong },
      } }));
      document.querySelector('section')!.style.cssText = dark
        ? 'background:#fff;color:#111' : 'background:#111;color:#eee';
      // Normalize computed colors without depending on rgb() vs color(srgb ...) serialization.
      const ctx = document.createElement('canvas').getContext('2d')!;
      const rgba = (color: string) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        return Array.from(ctx.getImageData(0, 0, 1, 1).data);
      };
      return ['main', 'section'].map(selector => {
        const root = document.querySelector(selector)!;
        const parent = getComputedStyle(selector === 'main' ? document.body : root);
        const mismatches = Array.from(root.querySelectorAll('*'))
          .filter(el => getComputedStyle(el).color !== parent.color).map(el => el.tagName);
        const headings = ['h1', 'h2', 'h3'].map(tag => {
          const style = getComputedStyle(root.querySelector(tag)!);
          return { tag, color: rgba(style.color), weight: style.fontWeight, size: style.fontSize };
        });
        const inline = getComputedStyle(root.querySelector('p code')!);
        const pre = getComputedStyle(root.querySelector('pre')!);
        const tints = [inline.backgroundColor, pre.backgroundColor, pre.borderTopColor].map(rgba);
        return { selector, ink: rgba(parent.color), paper: rgba(parent.backgroundColor), mismatches, headings, tints };
      });
    }, theme);
    for (const { selector, ink, paper, mismatches, headings, tints } of samples) {
      const context = `${theme} host, ${selector}`;
      const lightPaper = selector === 'main' ? theme === 'light' : theme === 'dark';
      assert.ok((lightPaper ? paper[0] - ink[0] : ink[0] - paper[0]) > 180, context);
      assert.deepEqual(mismatches, [], `${context} must inherit ${ink}`);
      assert.deepEqual(
        headings.map(h => [h.tag, h.weight, h.size]),
        [['h1', '600', '20px'], ['h2', '600', '16px'], ['h3', '600', '14px']],
        `${context} keeps heading typography hierarchy`,
      );
      for (const h of headings) {
        assert.deepEqual(h.color, ink, `${context} ${h.tag} must inherit local foreground`);
        assert.ok((lightPaper ? paper[0] - h.color[0] : h.color[0] - paper[0]) > 180,
          `${context} ${h.tag} contrast against ${paper}`);
      }
      for (const tint of tints) {
        // Allow rounding when the canvas unpremultiplies low-alpha pixels.
        assert.ok(tint[3] > 0 && tint[3] < 64 && tint.slice(0, 3).every((c, i) => Math.abs(c - ink[i]) < 12),
          `${context} expected a subtle tint of ${ink}, got ${tint}`);
      }
    }
  }
});

it('queues initial page reads until ready, correlates responses by kind and request, and expires lost requests', async () => {
  const { posted, bridge, connect, receive, timers } = mountBridgeEnv('https://gateway.test/', 'about:srcdoc', false);
  const read = bridge.getPageState();
  assert.equal(posted.length, 0);
  connect();
  const get = posted.find(m => m.leaf === 'page-state:get')!;
  const write = bridge.setPageState({ choice: 2 }, { expectedRevision: 0 });
  const set = posted.find(m => m.leaf === 'page-state:set')!;
  assert.equal(set.expectedRevision, 0);
  assert.notEqual(set.reqId, get.reqId);
  const response = { key: get.key, cap: get.cap, reqId: get.reqId, leaf: 'page-state:get-result', ok: true };
  receive({ ...response, key: 'other' });
  receive({ ...response, cap: 'other' });
  receive({ ...response, reqId: set.reqId });
  receive({ ...response, leaf: 'page-state:set-result', reqId: set.reqId, revision: 1, state: set.state });
  receive({ ...response, revision: 0, state: null });
  assert.deepEqual(structuredClone(await read), { ok: true, revision: 0, state: null });
  assert.deepEqual(structuredClone(await write), { ok: true, revision: 1, state: { choice: 2 } });
  const lost = bridge.getPageState();
  for (const expire of timers.splice(0)) expire();
  assert.deepEqual(structuredClone(await lost), { ok: false, revision: 0, state: null });
  const disconnected = mountBridgeEnv('about:blank', 'about:srcdoc', false);
  const expired = disconnected.bridge.setPageState({ count: 1 });
  for (const expire of disconnected.timers) expire();
  disconnected.connect();
  assert.equal((await expired).ok, false);
  assert.ok(!disconnected.posted.some(m => m.leaf === 'page-state:set'));
});

describe('@leaf/platform BRIDGE_RUNTIME cross-deliverable & external link routing', () => {
  it('rewrites ../ cross-issue relative links to canonical /api/deliverables/<target>/1/{raw|page} without stripping <cap>', () => {
    const bases = [
      {
        base: 'http://127.0.0.1:4317/api/deliverables/deliverables%2FI1%2Freport2.html/1/page/v2.abc.l.sig/',
        mdExpected: 'http://127.0.0.1:4317/api/deliverables/deliverables%2FI3%2Fnotes.md/1/raw',
        htmlExpected: 'http://127.0.0.1:4317/api/deliverables/deliverables%2FI3%2Fsummary.html/1/page?tab=2#sec',
      },
      {
        base: 'https://gw.test/team/api/deliverables/local%3A~%2FLeafAgent%2Fprojects%2FMaster%2Fdeliverables%2FI1%2Freport2.html/1/page/v2.abc.l.sig/',
        mdExpected:
          'https://gw.test/team/api/deliverables/local%3A~%2FLeafAgent%2Fprojects%2FMaster%2Fdeliverables%2FI3%2Fnotes.md/1/raw',
        htmlExpected:
          'https://gw.test/team/api/deliverables/local%3A~%2FLeafAgent%2Fprojects%2FMaster%2Fdeliverables%2FI3%2Fsummary.html/1/page?tab=2#sec',
      },
      {
        base: 'http://127.0.0.1:4317/api/deliverables/%2Ftmp%2Fexample-workspace%2Fwork%2Fdeliverables%2FI1%2Freport2.html/1/page/v2.abc.l.sig/',
        mdExpected: 'http://127.0.0.1:4317/api/deliverables/%2Ftmp%2Fexample-workspace%2Fwork%2Fdeliverables%2FI3%2Fnotes.md/1/raw',
        htmlExpected:
          'http://127.0.0.1:4317/api/deliverables/%2Ftmp%2Fexample-workspace%2Fwork%2Fdeliverables%2FI3%2Fsummary.html/1/page?tab=2#sec',
      },
    ];

    for (const { base, mdExpected, htmlExpected } of bases) {
      const env = mountBridgeEnv(base);
      const aMd = env.doc.createElement('a');
      aMd.setAttribute('href', '../I3/notes.md');
      env.body.appendChild(aMd);
      const ev1 = env.click(aMd);
      assert.equal(ev1.defaultPrevented, true);
      assert.equal(env.posted.at(-1)?.url, mdExpected);

      const aHtml = env.doc.createElement('a');
      aHtml.setAttribute('href', '../I3/summary.html?tab=2#sec');
      env.body.appendChild(aHtml);
      const ev2 = env.click(aHtml);
      assert.equal(ev2.defaultPrevented, true);
      assert.equal(env.posted.at(-1)?.url, htmlExpected);

      // Direct leafBridge.openLink('../I3/notes.md') also resolves cleanly
      env.posted.length = 0;
      assert.equal(env.bridge.openLink('../I3/notes.md'), true);
      assert.equal(env.posted.at(-1)?.url, mdExpected);
    }
  });

  it('preserves /page/<cap>/ URLs for non-climbing sibling links and fails closed on escape / encoded slash smuggling', () => {
    const base = 'http://127.0.0.1:4317/api/deliverables/deliverables%2FI1%2Freport2.html/1/page/v2.abc.l.sig/';
    const env = mountBridgeEnv(base);

    const aSib = env.doc.createElement('a');
    aSib.setAttribute('href', 'sibling.html');
    env.body.appendChild(aSib);
    const evSib = env.click(aSib);
    assert.equal(evSib.defaultPrevented, true);
    assert.equal(
      env.posted.at(-1)?.url,
      'http://127.0.0.1:4317/api/deliverables/deliverables%2FI1%2Freport2.html/1/page/v2.abc.l.sig/sibling.html',
    );

    env.posted.length = 0;
    assert.equal(env.bridge.openLink('./sub/chart.png'), true);
    assert.equal(
      env.posted.at(-1)?.url,
      'http://127.0.0.1:4317/api/deliverables/deliverables%2FI1%2Freport2.html/1/page/v2.abc.l.sig/sub/chart.png',
    );

    // Traversal escaping deliverables/ or smuggling %2f / %5c / %00 fails closed
    for (const bad of ['../../outside.md', '../../../etc/passwd', '../I3%2f..%2f..%2fsecret.txt', '../I3%5cbad.md', '../I3/bad%00.md']) {
      env.posted.length = 0;
      assert.equal(env.bridge.openLink(bad), false, `openLink must reject ${bad}`);
      assert.equal(env.posted.length, 0);

      const badAnchor = env.doc.createElement('a');
      badAnchor.setAttribute('href', bad);
      env.body.appendChild(badAnchor);
      const evBad = env.click(badAnchor);
      assert.equal(evBad.defaultPrevented, false);
      assert.equal(env.posted.length, 0);
    }
  });

  it('intercepts external https links even with onclick="event.stopPropagation()", SVG xlink:href, and about:srcdoc without <base>', () => {
    const base = 'http://127.0.0.1:4317/api/deliverables/deliverables%2FI1%2Freport2.html/1/page/v2.abc.l.sig/';
    const env = mountBridgeEnv(base);

    // 1. Anchor inside clickable card calling event.stopPropagation()
    const card = env.doc.createElement('div');
    let cardClicked = false;
    card.onclick = () => {
      cardClicked = true;
    };
    const extLink = env.doc.createElement('a');
    extLink.setAttribute('href', 'https://example.org/paper.pdf');
    extLink.onclick = (e) => {
      (e.stopPropagation as () => void)();
    };
    const labelSpan = env.doc.createElement('span');
    extLink.appendChild(labelSpan);
    card.appendChild(extLink);
    env.body.appendChild(card);

    const evCardLink = env.click(labelSpan);
    assert.equal(cardClicked, false, 'stopPropagation on <a> must still keep parent card handler from firing');
    assert.equal(evCardLink.defaultPrevented, true);
    assert.deepEqual(env.posted.length, 1);
    assert.equal(env.posted[0]?.leaf, 'openLink');
    assert.equal(env.posted[0]?.url, 'https://example.org/paper.pdf');

    // 2. Author onclick calling preventDefault() is respected and NOT forwarded
    env.posted.length = 0;
    const cancelledLink = env.doc.createElement('a');
    cancelledLink.setAttribute('href', 'https://example.org/cancelled');
    cancelledLink.onclick = (e) => {
      (e.preventDefault as () => void)();
    };
    env.body.appendChild(cancelledLink);
    env.click(cancelledLink);
    assert.equal(env.posted.length, 0);

    // 3. SVG <a xlink:href="https://...">
    const svgA = new FakeNode(1, 'a');
    svgA.setAttribute('xlink:href', 'https://diagram.example/node-1');
    env.body.appendChild(svgA);
    const evSvg = env.click(svgA);
    assert.equal(evSvg.defaultPrevented, true);
    assert.equal(env.posted.at(-1)?.url, 'https://diagram.example/node-1');

    // 4. about:srcdoc without <base href>
    const srcdocEnv = mountBridgeEnv('about:srcdoc', 'about:srcdoc');
    const srcdocExt = srcdocEnv.doc.createElement('a');
    srcdocExt.setAttribute('href', 'https://reference.example/guide');
    srcdocEnv.body.appendChild(srcdocExt);
    assert.equal(srcdocEnv.click(srcdocExt).defaultPrevented, true);
    assert.equal(srcdocEnv.posted.at(-1)?.url, 'https://reference.example/guide');

    const srcdocDeliv = srcdocEnv.doc.createElement('a');
    srcdocDeliv.setAttribute('href', '/api/deliverables/deliverables%2FI3%2Fnotes.md/1/raw');
    srcdocEnv.body.appendChild(srcdocDeliv);
    assert.equal(srcdocEnv.click(srcdocDeliv).defaultPrevented, true);
    assert.equal(srcdocEnv.posted.at(-1)?.url, '/api/deliverables/deliverables%2FI3%2Fnotes.md/1/raw');

    const srcdocIssue = srcdocEnv.doc.createElement('a');
    srcdocIssue.setAttribute('href', '/issue/I42');
    srcdocEnv.body.appendChild(srcdocIssue);
    assert.equal(srcdocEnv.click(srcdocIssue).defaultPrevented, true);
    assert.equal(srcdocEnv.posted.at(-1)?.leaf, 'openRef');
    assert.equal(srcdocEnv.posted.at(-1)?.target, 'I42');
  });

  it('posts the selection for annotation and restores and clears its highlight through host sync', () => {
    const env = mountBridgeEnv('https://gateway.test/');
    env.setSelection('sample');
    env.dispatchDocumentEvent('mouseup');
    const button = env.body.firstChild!.nextSibling!;
    assert.equal(button.getAttribute('data-leaf-sel-annotation'), '1');
    assert.equal(button.textContent, '+ 批注');
    env.click(button);
    assert.equal(env.posted.find(message => message.leaf === 'annotate')?.text, 'sample');

    const text = env.doc.createTextNode('the sample report');
    const styles = new Set<FakeNode>();
    Object.assign(env.doc, {
      head: {
        appendChild(node: FakeNode) { node.parentNode = this as unknown as FakeNode; styles.add(node); },
        removeChild(node: FakeNode) { styles.delete(node); },
      },
      createTreeWalker: () => {
        const nodes = [text];
        return { nextNode: () => nodes.shift() };
      },
      createRange: () => ({
        start: -1, end: -1,
        setStart(node: FakeNode, offset: number) { assert.equal(node, text); this.start = offset; },
        setEnd(node: FakeNode, offset: number) { assert.equal(node, text); this.end = offset; },
      }),
    });
    const items = [{ id: 'note', quote: 'sample' }];
    const hits = () => Array.from(env.highlights.get('leaf-annotation') ?? [], r => [r.start, r.end]);
    env.receive({ leaf: 'challenge', key: 'k-bridge', annotationItems: items });
    assert.deepEqual(hits(), [[4, 10]]);
    assert.match([...styles][0]!.textContent, /::highlight\(leaf-annotation\)/);
    env.receive({ leaf: 'annotationSync', key: 'k-bridge', items: [] });
    assert.deepEqual(hits(), []);
    env.receive({ leaf: 'annotationSync', key: 'k-bridge', items });
    assert.deepEqual(hits(), [[4, 10]]);
    assert.equal(styles.size, 1);

    text.nodeValue = 'first sample, second sample.';
    env.setSelection('sample', text, 21);
    env.dispatchDocumentEvent('selectionchange');
    env.click(button);
    const note = env.posted.filter(message => message.leaf === 'annotate').at(-1)!;
    assert.equal(note.beforeText, 'first sample, second');
    assert.equal(note.afterText, '.');
    env.receive({ leaf: 'annotationSync', key: 'k-bridge', items: [
      { id: 'second', quote: note.text, beforeText: note.beforeText, afterText: note.afterText },
    ] });
    assert.deepEqual(hits(), [[21, 27]]);
  });

  it('updates quote placement on resize even if the selection was initially outside the viewport', () => {
    const env = mountBridgeEnv('https://gateway.test/');
    env.resize(15);
    env.setSelection('selected text');
    env.dispatchDocumentEvent('mouseup');
    const button = env.body.firstChild!;
    assert.equal(button.style.display, 'none');
    env.resize(800);
    assert.equal(button.style.display, 'inline-flex');
    assert.equal(button.style.left, '20px');
    env.resize(104);
    assert.equal(button.style.left, '8px');
  });

  it('clears the captured selection and keeps quote feedback from resurfacing on later mouseup events', async () => {
    const env = mountBridgeEnv('https://gateway.test/');
    env.setSelection('selected report text');
    env.dispatchDocumentEvent('mouseup');
    const quoteButton = env.body.firstChild!;
    assert.equal(quoteButton.getAttribute('data-leaf-sel-quote'), '1');
    assert.equal(quoteButton.style.display, 'inline-flex');

    env.click(quoteButton);
    const draftMessage = env.posted.find((message) => message.leaf === 'draft');
    assert.equal(draftMessage?.text, 'selected report text');
    env.receive({ leaf: 'draftResult', key: 'k-bridge', id: draftMessage?.id, ok: true });
    await Promise.resolve();
    assert.equal(quoteButton.textContent, '已加入草稿');

    env.setSelection('choice button text');
    env.dispatchDocumentEvent('mouseup');
    assert.equal(quoteButton.textContent, '已加入草稿');
  });
});

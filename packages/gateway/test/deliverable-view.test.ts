import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import vm from 'node:vm';
import {
  closeBrowserWithTimeout, isLocalChromiumAvailable, launchLocalChromium, resolveConsoleDistDir,
} from '../../../scripts/lib/playwright-resolver.ts';
import { clearDraft, draftKeyForIssue, flushDraftPersistence, readDraftState, writeDraft, writeDraftQuote } from '../../../apps/console/src/core/state/drafts.ts';
import { readSelectedDraftItems, toggleComposerDraftItem } from '../../../apps/console/src/core/state/draft-injection.ts';
import { compileDraftAnnotations, packDraftAnnotations } from '../../../apps/console/src/core/state/artifact-annotations.ts';
import { artifactDraftTools, type DraftAnnotation } from '../../platform/src/artifact-bridge.ts';
import { packReportAnnotations } from '../src/routes/deliverable-view-annotations.ts';
import { indexDeliverableInTx, preExtractDeliverableBodyFromDisk } from '../../kernel/src/index.ts';
import { startGateway } from '../src/index.ts';
import { deliverableView, standaloneSkin } from '../src/routes/deliverable-view.ts';
import { startGatewayStack } from './helpers/stack.ts';

async function openDecision({ shared = false, binding = '&issueId=I1', format = 'html' } = {}, consoleDistDir: string | null = null) {
  const gw = await startGatewayStack({ createWorkDir: true, gatewayOptions: { consoleDistDir } });
  const file = path.join(gw.workDir, 'decision.' + format), now = Date.now();
  fs.writeFileSync(file, '<!doctype html><p>Decision</p>');
  gw.db.raw.prepare("INSERT INTO actors (id,name,kind,status,updated_at) VALUES ('agent1','Master','root','idle',?)").run(now);
  const addIssue = (num: number) => {
    const id = 'I' + num;
    gw.db.raw.prepare(`INSERT INTO issues (id,num,title,body,status,assignee_id,created_at,updated_at)
      VALUES (?,?,'Choice',?,'doing','agent1',?,?)`).run(id, num, '![[' + file + ']]', now, now);
    gw.db.raw.prepare(`INSERT INTO deliverables (source_kind,source_id,file_n,file_path,file_name,file_format,file_role,
      message_id,from_actor,at,from_feed,title,human_exposed_at,removed_from_source)
      VALUES ('issue',?,0,?,?,?,'embed',?,'agent1',?,0,'Choice',?,0)`)
      .run(id, file, path.basename(file), format, 'body:' + id, now + num, now);
  };
  addIssue(1);
  if (shared) addIssue(2);
  const url = gw.baseUrl + '/api/deliverables/' + encodeURIComponent(file) + '/1/page';
  const location = new URL(url + '?standalone=1' + binding);
  const rows = () => gw.db.raw.prepare("SELECT ref_id, payload FROM inbox WHERE sender_id='user' ORDER BY seq")
    .all().map(row => [row.ref_id, JSON.parse(String(row.payload))]);
  return { gw, file, location, addIssue, rows };
}

function storageArea() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null, removeItem: (k: string) => data.delete(k),
    setItem: (k: string, v: string) => { data.set(k, v); },
  };
}

// Execute the actual nonce script. Dispatch queued storage events separately so a stale
// notification, a concurrent edit, and another origin can all be exercised deterministically.
async function openViewer(
  location: URL, localStorage = storageArea(), profile = '',
) {
  const response = await fetch(location, { headers: { Cookie: profile } });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie')?.split(';')[0] ?? profile;
  const html = await response.text();
  const messages: any[] = [], requests: Promise<unknown>[] = [];
  const child = { postMessage: (m: unknown) => messages.push(structuredClone(m)) };
  const iframe: any = { contentWindow: child, inert: true };
  const href = html.match(/<a id="workbenchRelay" href="([^"]+)" hidden>/)?.[1];
  const relay = href ? { href, hidden: true } : null;
  const host: any = { localStorage };
  const document = {
    activeElement: iframe,
    querySelector: (tag: string) => tag === 'iframe' ? iframe : tag === '#workbenchRelay' ? relay : null,
  };
  const context = vm.createContext({
    window: host, localStorage, location, URL, URLSearchParams, crypto, TextEncoder, navigator: {}, setTimeout() {},
    document,
    fetch: (target: string, init: RequestInit = {}) => {
      const request = fetch(new URL(target, location), { ...init, headers: { ...init.headers, Cookie: cookie, Origin: location.origin } });
      requests.push(request.then(r => r.clone().text()));
      return request;
    },
  });
  const flush = async () => {
    do { await Promise.all(requests.splice(0)); await new Promise(resolve => setImmediate(resolve)); } while (requests.length);
  };
  vm.runInContext(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]!, context);
  iframe.onload();
  assert.equal(iframe.inert, true);
  const post = (data: object) => host.onmessage({ source: child, origin: 'null', data: { key: messages[0].key, ...data } });
  post({ leaf: 'ready' });
  await flush();
  assert.equal(iframe.inert, false);
  const mutate = (data: object) => {
    post({ leaf: 'draft', id: 'm', ...data });
    const result = messages.at(-1);
    assert.equal(result.leaf, 'draftResult');
    assert.equal(result.piplus, 'draftResult');
    assert.equal(result.key, messages[0].key);
    assert.equal(result.id, 'm');
    return result;
  };
  return {
    relay, messages, cookie, flush, post, mutate, document,
    change(key: string) { host.onstorage({ key, storageArea: localStorage, newValue: localStorage.getItem(key) }); },
    append(text: string, quote = false) { return mutate({ mode: 'append', text, quote }); },
    pick(itemId: string, text: string, group?: string) {
      return mutate({ mode: 'toggle', itemId, text, group, synced: true });
    },
  };
}

it('persists standalone sandbox page state through Gateway, reports conflicting edits and isolates shared files', async t => {
  const { gw, location } = await openDecision({ shared: true });
  t.after(gw.cleanup);
  const first = await openViewer(location);
  const request = async (viewer: typeof first, reqId: string, state?: object, expectedRevision?: number) => {
    viewer.post({ leaf: state ? 'page-state:set' : 'page-state:get', cap: '', reqId, state, expectedRevision });
    await viewer.flush();
    return viewer.messages.find(m => m.reqId === reqId);
  };
  const empty = await request(first, 'initial');
  assert.equal(empty.revision, 0);
  assert.equal(empty.state, null);
  const saved = await request(first, 'save', { choice: 1 }, empty.revision);
  assert.equal(saved.ok, true);
  assert.equal(saved.revision, 1);
  const conflict = await request(first, 'stale', { choice: 2 }, 0);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.revision, 1);
  assert.deepEqual(conflict.state, { choice: 1 });
  assert.equal((await request(first, 'oversize', { title: '图'.repeat(11000) }, 1)).ok, false);
  assert.equal((await request(first, 'invalid', { choice: 3 }, -1)).ok, false);
  const reloaded = await openViewer(location, undefined, first.cookie);
  assert.deepEqual((await request(reloaded, 'read')).state, { choice: 1 });
  location.searchParams.set('issueId', 'I2');
  const other = await openViewer(location, undefined, first.cookie);
  assert.equal((await request(other, 'other')).state, null);
});

it('Console and viewer share selections without exposing private notes or sending a reply', async t => {
  const { gw, location, file, rows } = await openDecision();
  t.after(gw.cleanup);
  const area = storageArea(), key = draftKeyForIssue('I1');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: area });
  t.after(() => Reflect.deleteProperty(globalThis, 'localStorage'));
  toggleComposerDraftItem(key, 'yes', '同意', file, 'decision');
  toggleComposerDraftItem(key, 'extra', '另外复核', file);
  writeDraft(key, readDraftState(key).text + '\n\n工作台备注');
  flushDraftPersistence(key);
  const viewer = await openViewer(location, area);
  assert.deepEqual(viewer.messages[0].draftItems, [{ id: 'yes', group: 'decision', text: '同意' }, { id: 'extra', text: '另外复核' }]);
  assert.deepEqual(viewer.messages.find(message => message.leaf === 'draftSync')?.items, [
    { id: 'yes', group: 'decision', text: '同意' }, { id: 'extra', text: '另外复核' },
  ]);
  assert.equal(viewer.relay?.hidden, false);
  assert.equal(viewer.pick('no', '暂缓', 'decision').status, 'replaced');
  assert.equal(viewer.relay?.hidden, false);
  assert.equal(viewer.pick('extra', '另外复核').status, 'removed');
  assert.deepEqual(readSelectedDraftItems(key, file), [{ id: 'no', group: 'decision' }]);
  assert.match(readDraftState(key).text, /^暂缓\n+工作台备注$/);
  await viewer.flush();

  const next = await openViewer(location, area, viewer.cookie);
  assert.equal(next.relay?.hidden, false);
  assert.deepEqual(next.messages[0].draftItems, [{ id: 'no', group: 'decision', text: '暂缓' }]);
  clearDraft(key);
  next.change(key);
  viewer.change(key);
  assert.deepEqual(next.messages.at(-1).items, []);
  assert.equal(viewer.relay?.hidden, true);
  toggleComposerDraftItem(key, 'yes', '同意', file, 'decision');
  writeDraft(key, '同意\n\n工作台新备注');
  flushDraftPersistence(key);
  next.change(key);
  viewer.change(key);
  assert.deepEqual(next.messages.at(-1).items, [{ id: 'yes', group: 'decision', text: '同意' }]);
  assert.equal(viewer.relay?.hidden, false);
  assert.equal(next.relay?.hidden, false);
  assert.doesNotMatch(JSON.stringify([viewer.messages, next.messages]), /备注/);
  assert.deepEqual(rows(), []);
});

it('only a successful in-tab mutation shows the relay and removing the final selection hides it', async t => {
  const { gw, location, rows } = await openDecision();
  t.after(gw.cleanup);
  const area = storageArea(), key = draftKeyForIssue('I1');
  const viewer = await openViewer(location, area);
  assert.deepEqual(viewer.relay, { href: '/issue/I1', hidden: true });
  const rejected = (result: any, error: string) => {
    assert.equal(result.ok, false);
    assert.equal(result.status, 'rejected');
    assert.equal(result.error, error);
    assert.equal(viewer.relay?.hidden, true);
  };
  viewer.document.activeElement = null;
  rejected(viewer.pick('plan', 'A'), 'no_user_gesture');
  viewer.document.activeElement = viewer.document.querySelector('iframe');
  rejected(viewer.pick('bad id', 'A'), 'invalid_payload');
  rejected(viewer.mutate({ mode: 'unknown', text: 'A' }), 'invalid_payload');
  rejected(viewer.append('   '), 'empty_text');
  rejected(viewer.append('x'.repeat(20001)), 'too_long');
  rejected(viewer.append('x\n'.repeat(7500), true), 'too_long');
  assert.equal(area.getItem(key), null);
  const first = viewer.pick('plan', 'A');
  assert.equal(first.ok, true);
  assert.equal(first.selected, true);
  assert.equal(first.status, 'appended');
  assert.equal(viewer.relay?.hidden, false);
  const second = viewer.pick('plan', 'A');
  assert.equal(second.selected, false);
  assert.equal(second.status, 'removed');
  assert.equal(area.getItem(key), null);
  assert.equal(viewer.relay?.hidden, true);
  assert.equal(viewer.append('one\ntwo', true).status, 'appended');
  assert.equal(viewer.append('note').ok, true);
  assert.equal(area.getItem(key), '关于交付物「decision.html」中的这段内容：\n> one\n> two\nnote');
  assert.equal(viewer.relay?.hidden, false);
  await viewer.flush();
  assert.deepEqual(rows(), []);
});

it('a local Gateway port change restores the same browser draft and subsequent edits supersede the old origin', async t => {
  const { gw, location, rows } = await openDecision();
  t.after(gw.cleanup);
  const firstArea = storageArea();
  const first = await openViewer(location, firstArea);
  first.append('迁移时保留');
  first.pick('extra', '附加项');
  await first.flush();
  const second = await startGateway({
    host: '127.0.0.1', port: 0, stateDbPath: gw.dbPath, settingsPath: gw.settingsPath,
    socketPath: gw.socketPath, tracesDir: gw.tracesDir, workFileRoots: [gw.workDir], autoDiscoverPlugins: false,
  });
  t.after(() => second.close());
  const otherPort = new URL(location.pathname + location.search, second.address().url);
  assert.notEqual(otherPort.port, location.port);
  const key = draftKeyForIssue('I1'), secondArea = storageArea();
  assert.deepEqual((await openViewer(otherPort)).messages[0].draftItems, []);
  const migrated = await openViewer(otherPort, secondArea, first.cookie);
  assert.equal(secondArea.getItem(key), firstArea.getItem(key));
  assert.equal(migrated.relay?.hidden, false);
  migrated.pick('extra', '附加项');
  assert.equal(secondArea.getItem(key), '迁移时保留');
  await migrated.flush();
  await openViewer(location, firstArea, first.cookie);
  assert.equal(firstArea.getItem(key), '迁移时保留');
  assert.deepEqual(rows(), []);
});

it('Console edits and clear still supersede the private backup after the viewer closes', async t => {
  const { gw, location } = await openDecision();
  t.after(gw.cleanup);
  const area = storageArea(), viewer = await openViewer(location, area);
  viewer.append('独立窗口的旧草稿');
  await viewer.flush();
  const key = draftKeyForIssue('I1'), original = fetch;
  async function fromConsole(edit: () => void) {
    const writes: Promise<Response>[] = [];
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: area });
    Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
    try {
      globalThis.fetch = (url, init) => {
        const request = original(url, { ...init, headers: { ...init?.headers, Cookie: viewer.cookie, Origin: location.origin } });
        writes.push(request);
        return request;
      };
      edit();
      flushDraftPersistence(key);
      assert.deepEqual((await Promise.all(writes)).map(r => r.status), [200]);
    } finally {
      globalThis.fetch = original;
      Reflect.deleteProperty(globalThis, 'localStorage');
      Reflect.deleteProperty(globalThis, 'location');
    }
  }
  await fromConsole(() => writeDraft(key, '工作台新草稿'));
  const other = storageArea();
  await openViewer(location, other, viewer.cookie);
  assert.equal(other.getItem(key), '工作台新草稿');
  await fromConsole(() => clearDraft(key));
  await openViewer(location, other, viewer.cookie);
  assert.equal(other.getItem(key), null);
});

it('unbound pages recover their own notes without touching an issue draft', async t => {
  const { gw } = await openDecision();
  t.after(gw.cleanup);
  const file = path.join(gw.workDir, 'unbound.html');
  fs.writeFileSync(file, '<!doctype html><p>Review</p>');
  const url = new URL(gw.baseUrl + '/api/deliverables/' + encodeURIComponent(file) + '/1/page?standalone=1');
  const area = storageArea();
  area.setItem(draftKeyForIssue('I1'), '工单批注');
  const viewer = await openViewer(url, area);
  assert.equal(viewer.relay, null);
  assert.equal(viewer.append('单独的文件批注').ok, true);
  await viewer.flush();
  const key = 'leaf:draft:page:' + file.replaceAll('\\', '/');
  assert.equal(area.getItem(draftKeyForIssue('I1')), '工单批注');
  assert.equal(area.getItem(key), '单独的文件批注');
  const other = storageArea();
  await openViewer(url, other, viewer.cookie);
  assert.equal(other.getItem(key), '单独的文件批注');
});

it('closed issues keep their draft destination without sending or reopening on selection', async t => {
  const { gw, location, rows } = await openDecision();
  t.after(gw.cleanup);
  gw.db.raw.exec("UPDATE issues SET status = 'done' WHERE id = 'I1'");
  const area = storageArea(), viewer = await openViewer(location, area);
  viewer.append('待确认');
  await viewer.flush();
  assert.deepEqual(viewer.relay, { href: '/issue/I1', hidden: false });
  assert.equal(area.getItem(draftKeyForIssue('I1')), '待确认');
  assert.deepEqual(rows(), []);
  assert.equal(gw.db.raw.prepare("SELECT status FROM issues WHERE id = 'I1'").get()?.status, 'done');
});

it('notes, checkboxes and setDraft survive reload without leaking private text to the frame', async t => {
  const { gw, location } = await openDecision();
  t.after(gw.cleanup);
  const area = storageArea(), view = await openViewer(location, area);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: area });
  t.after(() => Reflect.deleteProperty(globalThis, 'localStorage'));
  view.append('正文\n第二行  ');
  view.pick('one', '甲');
  view.pick('two', '乙');
  assert.equal(view.mutate({ mode: 'replace_block', text: '旧决定' }).status, 'appended');
  await view.flush();
  const again = await openViewer(location, area, view.cookie);
  assert.deepEqual(again.messages[0].draftItems, [{ id: 'one', text: '甲' }, { id: 'two', text: '乙' }]);
  again.pick('one', '甲');
  assert.equal(again.mutate({ mode: 'replace_block', text: '新决定' }).status, 'replaced');
  assert.equal(readDraftState(draftKeyForIssue('I1')).text, '乙\n新决定\n正文\n第二行  ');
  assert.doesNotMatch(JSON.stringify(again.messages), /正文|决定|第二行/);
  await again.flush();
});

it('stale clicks preserve concurrent edits and a workspace change clears the viewer snapshot', async t => {
  const { gw, location } = await openDecision();
  t.after(gw.cleanup);
  const area = storageArea(), key = draftKeyForIssue('I1');
  const viewer = await openViewer(location, area);
  area.setItem(key, '工作台修改');
  assert.equal(viewer.pick('choice', 'A').error, 'draft_changed');
  assert.equal(area.getItem(key), '工作台修改');
  assert.equal(viewer.relay?.hidden, false);
  assert.equal(viewer.pick('choice', 'A').selected, true);
  await viewer.flush();
  area.setItem('leaf.workspace.dbEpoch', 'different');
  area.setItem(key, 'other workspace');
  viewer.change('leaf.workspace.dbEpoch');
  assert.deepEqual(viewer.messages.at(-1).items, []);
  assert.equal(viewer.relay?.hidden, true);
  assert.equal(viewer.append('stale').error, 'draft_changed');
  assert.equal(area.getItem(key), 'other workspace');
});

it('viewer preserves Console quotes and attachments and never advertises memory-only drafts as synced', async t => {
  const { gw, location, rows } = await openDecision();
  t.after(gw.cleanup);
  const area = storageArea(), key = draftKeyForIssue('I1');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: area });
  t.after(() => Reflect.deleteProperty(globalThis, 'localStorage'));
  writeDraft(key, '含引用的批注');
  writeDraftQuote(key, { scopeKey: key, sourceMessageId: 'inbox:12', authorLabel: 'A', excerpt: '引用正文' });
  const attachments = JSON.stringify([{ id: 'att-1', kind: 'image', name: 'shot.png', url: '/api/images/shot-1.png' }]);
  area.setItem('leaf:draft-att:' + key, attachments);
  const viewer = await openViewer(location, area);
  viewer.pick('add', '加入');
  assert.equal(readDraftState(key).quote?.excerpt, '引用正文');
  assert.equal(area.getItem('leaf:draft-att:' + key), attachments);
  assert.doesNotMatch(JSON.stringify(viewer.messages), /引用正文|shot\.png/);
  await viewer.flush();
  clearDraft(key);
  viewer.change(key);
  viewer.append('TEST_API_KEY=' + 'x'.repeat(16));
  await viewer.flush();
  assert.equal(area.getItem(key), null);
  assert.equal(viewer.relay?.hidden, true);
  const other = storageArea();
  await openViewer(location, other, viewer.cookie);
  assert.equal(other.getItem(key), null);
  assert.deepEqual(rows(), []);
});

it('standalone Markdown renders GFM, keeps raw markup inert and syncs a sourced quote after free text', async t => {
  const chromium = isLocalChromiumAvailable();
  if (!chromium.available) return t.skip('[CAPABILITY_SKIP] ' + chromium.reason);
  const { gw, location, file, rows } = await openDecision({ format: 'md' });
  t.after(gw.cleanup);
  fs.writeFileSync(file, '# Review\n\nA | B\n---|---\nC | D\n\nQuote this\n\n<script>window.ran = true</script>');
  const { browser } = await launchLocalChromium({ headless: true });
  t.after(() => closeBrowserWithTimeout(browser));
  const page = await browser.newPage();
  await page.goto(location.href);
  const frame = page.frameLocator('iframe');
  assert.equal(await frame.locator('h1').innerText(), 'Review');
  assert.deepEqual(await frame.locator('td').allInnerTexts(), ['C', 'D']);
  assert.equal(await frame.locator('main script').count(), 0);
  const editor = page.locator('#replyEditor');
  await editor.fill('Comment');
  await page.locator('#workbenchRelay').waitFor({ state: 'visible' });
  await frame.getByText('Quote this').click({ clickCount: 3 });
  await frame.locator('[data-leaf-sel-quote]').click();
  const key = draftKeyForIssue('I1');
  await page.waitForFunction((k: string) => localStorage.getItem(k)?.includes('decision.md'), key);
  const text = await editor.inputValue();
  assert.match(text, /^Comment\n关于交付物「decision\.md」中的这段内容：\n> Quote this/);
  await page.reload();
  await page.waitForFunction((value: string) => document.querySelector<HTMLTextAreaElement>('#replyEditor')?.value === value, text);
  assert.deepEqual(rows(), []);
});

it('Console search reveals a hit across HTML nodes and in the final batch of a large Markdown report', async t => {
  const chromium = isLocalChromiumAvailable(), dist = resolveConsoleDistDir(undefined, undefined, {});
  if (!chromium.available || !dist) return t.skip(!dist ? 'Console dist missing' : chromium.reason);
  const { browser } = await launchLocalChromium({ headless: true });
  t.after(() => closeBrowserWithTimeout(browser));
  for (const format of ['html', 'md']) {
    const { gw, file } = await openDecision({ format }, dist);
    t.after(gw.cleanup);
    fs.writeFileSync(file, format === 'html'
      ? '<!doctype html><h1>Overview</h1>' + '<p>Item</p>'.repeat(120) + '<p>silver<strong>Needle</strong></p>'
      : '# Overview\n\n' + ('detail '.repeat(26) + '\n\n').repeat(120) + 'silverNeedle');
    const db = gw.db.raw;
    db.prepare('UPDATE issues SET owner_exposed_at=created_at').run();
    db.prepare('UPDATE actors SET work_dir=?').run(gw.workDir);
    const row = db.prepare('SELECT rowid FROM deliverables WHERE file_path=?').get(file)!;
    indexDeliverableInTx(db, {
      rowid: Number(row.rowid), sourceKind: 'issue', sourceId: 'I1', fileN: 0, filePath: file,
      fileName: path.basename(file), fromActor: 'agent1', title: 'Choice',
      preExtractedBody: preExtractDeliverableBodyFromDisk(file, { workspaceRoots: [gw.workDir] }),
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(10_000);
    await page.addInitScript(() => {
      if (window === top) localStorage.setItem('leaf.onboarding.dismissed.user', '1');
    });
    await page.goto(gw.baseUrl + '/chat');
    await page.locator('[data-chat-pane] textarea').first().waitFor();
    await page.keyboard.press('Control+k');
    const input = page.locator('[data-command-input-wrapper] input');
    await input.fill('silverNeedle');
    await page.locator('[data-command-item]').first().waitFor();
    await input.press('Enter');
    const doc = format === 'md' ? page : await (await page.waitForSelector('[data-artifact-html] iframe:visible')).contentFrame();
    await doc.waitForFunction(() => {
      const range = CSS.highlights.get('leaf-hit')?.values().next().value;
      if (range?.toString() !== 'silverNeedle') return false;
      const rect = range.getBoundingClientRect();
      return rect.top > 0 && rect.bottom <= window.innerHeight;
    });
    await page.close();
  }
});

it('mobile standalone keeps wide content inside opt-in table scrollers and code blocks', async t => {
  const chromium = isLocalChromiumAvailable();
  if (!chromium.available) return t.skip('[CAPABILITY_SKIP] ' + chromium.reason);
  const { gw, location, file } = await openDecision();
  t.after(gw.cleanup);
  const wide = 'w'.repeat(200);
  fs.writeFileSync(file, '<!doctype html><div class="leaf-table-scroll"><table><tr><td>' + wide + '</td></tr></table></div><pre>' + wide + '</pre>');
  const { browser } = await launchLocalChromium({ headless: true });
  t.after(() => closeBrowserWithTimeout(browser));
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  await page.goto(location.href);
  const frame = page.frameLocator('iframe');
  for (const selector of ['.leaf-table-scroll', 'pre']) {
    assert.equal(await frame.locator(selector).evaluate((el: HTMLElement) =>
      el.scrollWidth > el.clientWidth && el.ownerDocument.documentElement.scrollWidth <= 390), true);
  }
  assert.equal(await page.locator('footer textarea:visible').count(), 1);
});

it('private state is bounded, isolated from public page slots and checked for stale writes', async t => {
  const { gw, location } = await openDecision({ shared: true });
  t.after(gw.cleanup);
  const area = storageArea(), view = await openViewer(location, area);
  view.append('私人草稿');
  await view.flush();
  const state = location.origin + location.pathname + '/state';
  const draft = state + '?part=draft&issueId=I1';
  const { revision, dbEpoch } = JSON.parse(area.getItem('leaf:draft:port:' + draftKeyForIssue('I1'))!);
  const headers = { Cookie: view.cookie, 'X-Leaf-Draft': dbEpoch, Origin: location.origin };
  assert.equal((await (await fetch(state, { headers })).json()).state, null);
  assert.equal((await (await fetch(state + '?part=fields', { headers })).json()).state, null);
  assert.equal((await (await fetch(state + '?part=draft&issueId=I2', { headers })).json()).state, null);
  for (const opts of [{ Cookie: '' }, { 'X-Leaf-Draft': 'other' }, { Origin: 'null' }, { 'X-Forwarded-For': '192.0.2.1' }]) {
    assert.equal((await fetch(draft, { headers: { ...headers, ...opts } })).status, 403);
  }
  const write = (raw: string, revision: number) => fetch(draft, {
    headers: { ...headers, 'Content-Type': 'application/json' }, method: 'PUT', body: JSON.stringify({ raw, revision }),
  });
  assert.equal((await write('过时的内容', revision - 1)).status, 200);
  assert.equal((await write('x'.repeat(270000), revision + 1)).status, 413);
  assert.equal((await write('TEST_API_KEY=' + 'x'.repeat(16), revision + 2)).status, 400);
  const stored = await (await fetch(draft, { headers })).json();
  assert.deepEqual(stored.state, { raw: '私人草稿', revision });
});

it('the relay and draft stay bound to the selected issue even after another issue reuses the file', async t => {
  const { gw, location, addIssue } = await openDecision({ binding: '' });
  t.after(gw.cleanup);
  const area = storageArea(), pinned = await openViewer(location, area);
  addIssue(2);
  pinned.append('first');
  await pinned.flush();
  assert.deepEqual(pinned.relay, { href: '/issue/I1', hidden: false });
  location.searchParams.set('issueId', 'I1');
  const viewer = await openViewer(location, area, pinned.cookie);
  viewer.append('second');
  await viewer.flush();
  assert.deepEqual(viewer.relay, { href: '/issue/I1', hidden: false });
  assert.equal(area.getItem(draftKeyForIssue('I1')), 'first\nsecond');
  assert.equal(area.getItem(draftKeyForIssue('I2')), null);
});

it('ambiguous, unrelated and duplicate issue parameters leave a shared file read-only', async t => {
  const { gw, location } = await openDecision({ shared: true, binding: '' });
  t.after(gw.cleanup);
  for (const binding of ['', '&issueId=I3', '&issueId=I1&issueId=I2']) {
    const viewer = await openViewer(new URL(location.href + binding));
    assert.equal(viewer.messages[0].readOnly, true);
    assert.equal(viewer.relay, null);
    assert.equal(viewer.append('A').error, 'read_only');
  }
});

it('relays unindexed issue deliverables locally only for a single matching issue directory and id', async t => {
  const { gw, addIssue, rows } = await openDecision();
  t.after(gw.cleanup);
  addIssue(2);
  const dir = path.join(gw.workDir, 'deliverables', 'I1', 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'preview.html');
  fs.writeFileSync(file, '<!doctype html><p>Preview</p>');
  const url = (name: string, query: string) =>
    new URL(gw.baseUrl + '/api/deliverables/' + encodeURIComponent(name) + '/1/page?standalone=1&' + query);
  for (const name of [file, 'deliverables/I1/reports/preview.html']) {
    const area = storageArea();
    const viewer = await openViewer(url(name, 'issueId=I1'), area);
    assert.equal(viewer.messages[0].readOnly, false);
    assert.deepEqual(viewer.relay, { href: '/issue/I1', hidden: true });
    assert.equal(viewer.pick('plan', 'Plan A').ok, true);
    assert.deepEqual(viewer.relay, { href: '/issue/I1', hidden: false });
    assert.equal(area.getItem(draftKeyForIssue('I1'))?.includes('Plan A'), true);
    assert.equal(area.getItem(draftKeyForIssue('I2')), null);
    assert.equal(viewer.pick('plan', 'Plan A').selected, false);
    assert.equal(viewer.relay?.hidden, true);
  }
  for (const query of ['issueId=I2', 'issueId=I01', 'issueId=I1&issueId=I1', 'issueId=I1%20', 'issueId=I1%3C']) {
    const viewer = await openViewer(url(file, query));
    assert.equal(viewer.relay, null);
    assert.equal(viewer.append('unrelated').error, 'read_only');
  }
  gw.db.raw.prepare("UPDATE deliverables SET file_path=?,file_name='preview.html' WHERE source_id='I2'").run(file);
  const indexed = await openViewer(url(file, 'issueId=I1'));
  assert.equal(indexed.relay, null);
  assert.equal(indexed.append('wrong binding').error, 'read_only');
  assert.deepEqual(rows(), []);
});

it('standalone links require focused iframe activation and reject unfocused or expired gestures', () => {
  const opened: string[][] = [];
  const events = new EventTarget();
  const host: any = { addEventListener: events.addEventListener.bind(events), open: (...args: string[]) => opened.push(args) };
  let key = '';
  const child = { postMessage: (m: { key: string }) => { key = m.key; } };
  const frame: any = { contentWindow: child };
  const document = { activeElement: frame, querySelector: (tag: string) => tag === 'iframe' ? frame : null };
  const navigator: any = {};
  const location = new URL('https://gateway.test/team/api/deliverables/doc.html/1/page?standalone=1');
  const script = deliverableView().buffer.toString().match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]!;
  vm.runInNewContext(script, { window: host, document, navigator, location, URL, crypto, setTimeout() {} });
  frame.onload();
  const post = (data: object, source: object = child, origin = 'null') =>
    host.onmessage({ source, origin, data: { key, ...data } });
  const external = { leaf: 'openLink', url: 'https://outside.test/news#item' };
  const ref = { leaf: 'openRef', target: 'I4968' };
  navigator.userActivation = { isActive: true };
  post(external);
  post({ leaf: 'ready' });
  post(external, {});
  post(external, child, location.origin);
  post({ ...ref, key: 'stale' });
  // Unfocused iframe MUST be rejected even when outer userActivation is active or forged gestureAt is supplied.
  document.activeElement = {};
  post(external);
  post({ ...external, gestureAt: Date.now() + 10 });
  events.dispatchEvent(new Event('pointerdown'));
  post(external);
  post(ref);
  delete navigator.userActivation;
  post(external);
  document.activeElement = frame;
  navigator.userActivation = { isActive: false };
  post(ref);
  navigator.userActivation.isActive = true;
  for (const url of [
    'javascript:alert(1)', 'file:///tmp/x', 'data:text/html,x', '//outside.test/', '/\\outside.test/',
    'https://user@outside.test/', '/settings', '/team/api/deliverables/../settings',
    '/team/api/deliverables-other/doc', location.origin + '/api/issues/I2', null,
  ]) post({ ...external, url });
  for (const target of ['I0/other', 'I1234567890123', 'i1', 42, null]) post({ ...ref, target });
  assert.deepEqual(opened, []);
  post(external);
  post({ ...external, url: '/api/deliverables/a%2Fb.txt/1/raw?download=1' });
  post(ref);
  assert.deepEqual(opened, [
    [external.url, '_blank', 'noopener,noreferrer'],
    [location.origin + '/team/api/deliverables/a%2Fb.txt/1/raw?download=1', '_blank', 'noopener'],
    [location.origin + '/team/issue/I4968', '_blank', 'noopener'],
  ]);
});

it('real sandbox clicks open external links, sibling files and issue refs without replacing the draft', async t => {
  const chromium = isLocalChromiumAvailable();
  if (!chromium.available) return t.skip('[CAPABILITY_SKIP] ' + chromium.reason);
  const passphrase = 'preview-test-passphrase';
  const gw = await startGatewayStack({
    createWorkDir: true,
    gatewayOptions: { requireAuth: true, authPassphrase: passphrase },
  });
  t.after(gw.cleanup);
  const file = path.join(gw.workDir, 'report.html');
  const url = gw.baseUrl + '/api/deliverables/' + encodeURIComponent(file) + '/1/page?standalone=1';
  const siblingFile = path.join(gw.workDir, 'notes.html');
  fs.writeFileSync(siblingFile, '<p>sibling text</p>');
  fs.writeFileSync(file, [
    '<!doctype html><html><head></head><body>',
    '<button id="draft" onclick="window.leafBridge.appendDraft(this.innerText)">keep this draft</button>',
    '<a id="external" href="https://outside.invalid/docs" target="_blank"><span>External</span></a>',
    '<a id="sibling" href="./notes.html" target="_blank">Sibling</a>',
    '<a id="issue" href="/issue/I2">Issue link</a> [[I4968|Preview]]',
    '</body></html>',
  ].join(''));
  const { browser } = await launchLocalChromium({ headless: true });
  t.after(() => closeBrowserWithTimeout(browser));
  const context = await browser.newContext();
  const login = await context.request.post(gw.baseUrl + '/api/session', {
    data: { passphrase }, headers: { Origin: gw.baseUrl },
  });
  assert.equal(login.status(), 200);
  await context.route('https://outside.invalid/**', (route: any) => route.fulfill({ body: 'external' }));
  const page = await context.newPage();
  await page.goto(url);
  const frame = page.frameLocator('iframe');
  const draftKey = 'leaf:draft:page:' + file.replaceAll('\\', '/');
  await frame.locator('#draft').click();
  await page.waitForFunction((key: string) => localStorage.getItem(key) === 'keep this draft', draftKey);
  for (const [selector, expected] of [
    ['#external span', 'https://outside.invalid/docs'],
    ['#sibling', gw.baseUrl + '/api/deliverables/' + encodeURIComponent(siblingFile) + '/1/page?standalone=1'],
    ['.leaf-issue-ref', gw.baseUrl + '/issue/I4968'],
    ['#issue', gw.baseUrl + '/issue/I2'],
  ]) {
    const [tab] = await Promise.all([
      context.waitForEvent('page', { timeout: 5_000 }),
      frame.locator(selector).click({ timeout: 5_000 }),
    ]);
    await tab.waitForLoadState();
    assert.equal(tab.url(), expected);
    assert.equal(await tab.evaluate(() => window.opener), null);
    if (selector === '#sibling') assert.equal(await tab.frameLocator('iframe').locator('body').innerText(), 'sibling text');
    if (selector === '#external span') assert.equal(await tab.evaluate(() => document.referrer), '');
    await tab.close();
  }
  assert.equal(page.url(), url);
  assert.equal(await page.evaluate((key: string) => localStorage.getItem(key), draftKey), 'keep this draft');
  assert.equal(await frame.locator('.leaf-issue-ref').textContent(), 'I4968 · Preview');
});

async function authenticatedPreview(t: TestContext, html: string) {
  const chromium = isLocalChromiumAvailable();
  const consoleDistDir = resolveConsoleDistDir(undefined, undefined, {});
  if (!chromium.available || !consoleDistDir) return t.skip(!consoleDistDir ? 'Console dist missing' : chromium.reason);
  const passphrase = 'preview-test-passphrase';
  const gw = await startGatewayStack({
    createWorkDir: true,
    gatewayOptions: { consoleDistDir, requireAuth: true, authPassphrase: passphrase },
    seed(db, { workDir }) {
      const file = path.join(workDir, 'decision.html'), now = Date.now();
      fs.writeFileSync(file, html);
      db.raw.prepare(`INSERT INTO issues (id,num,title,body,status,created_at,updated_at,owner_exposed_at)
        VALUES ('I1',1,'Decision',?,'doing',?,?,?)`).run('![[' + file + ']]', now, now, now);
      db.raw.prepare(`INSERT INTO deliverables (source_kind,source_id,file_n,file_path,file_name,file_format,file_role,
        message_id,from_actor,at,from_feed,title,human_exposed_at,removed_from_source)
        VALUES ('issue','I1',0,?,'decision.html','html','embed','body:I1','agent1',?,0,'Decision',?,0)`)
        .run(file, now, now);
    },
  });
  t.after(gw.cleanup);
  const file = path.join(gw.workDir, 'decision.html');
  const url = gw.baseUrl + '/api/deliverables/' + encodeURIComponent(file) + '/1/page';
  assert.equal((await fetch(url)).status, 401);
  const { browser } = await launchLocalChromium();
  t.after(() => closeBrowserWithTimeout(browser));
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const login = await context.request.post(gw.baseUrl + '/api/session', {
    data: { passphrase }, headers: { Origin: gw.baseUrl },
  });
  assert.equal(login.status(), 200);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    if (window === window.top) localStorage.setItem('leaf.onboarding.dismissed.user', '1');
  });
  await page.goto(gw.baseUrl + '/issue/I1');
  await page.locator('[data-ref-action="open-pane"]').click();
  // During a refresh the previous frame stays painted, hidden from accessibility.
  const selector = '[data-artifact-html] iframe:not([aria-hidden="true"])';
  assert.equal(await page.locator(selector).getAttribute('sandbox'), 'allow-scripts allow-downloads');
  return { page, context, selector, url, file };
}

it('authenticated opaque frames download siblings and blobs, allow video fullscreen and gate clipboard writes', async t => {
  const preview = await authenticatedPreview(t, `<!doctype html><html><head></head><body>
    <a href="sibling.txt" download>Save</a>
    <a href="sibling.txt" download="custom.txt">Rename</a>
    <a id="blob" download="local.txt">Blob</a>
    <video></video><button onclick="window.fullscreen=document.querySelector('video').requestFullscreen()">Full</button>
    <button onclick="window.copied=copy()">Copy</button>
    <script>
      document.querySelector('#blob').href=URL.createObjectURL(new Blob(['local']));
      async function copy(){
        const results=[];
        for(const value of ['x'.repeat(1048577),...Array(9).fill('sample')]){
          try{results.push(typeof await navigator.clipboard.writeText(value))}
          catch(e){results.push(e instanceof DOMException && e.name)}
        }
        return results;
      }
    </script></body></html>`);
  if (!preview) return;
  const { page, context, selector, url, file } = preview;
  fs.writeFileSync(path.join(path.dirname(file), 'sibling.txt'), 'sibling');
  await context.grantPermissions(['clipboard-write', 'clipboard-read']);
  for (const standalone of [false, true]) {
    if (standalone) await page.goto(url + '?standalone=1');
    const frame = page.frameLocator(standalone ? 'iframe' : selector);
    const root = frame.locator('html[data-leaf-embedded="1"]');
    assert.deepEqual(await root.evaluate(() => [self.origin, document.fullscreenEnabled]), ['null', true]);
    for (const [text, name, content] of [
      ['Save', 'sibling.txt', 'sibling'], ['Rename', 'custom.txt', 'sibling'], ['Blob', 'local.txt', 'local'],
    ]) {
      const [download] = await Promise.all([page.waitForEvent('download'), frame.getByText(text, { exact: true }).click()]);
      assert.equal(download.suggestedFilename(), name);
      if (text !== 'Blob') assert.match(download.url(), /\/page\/[^/]+\/sibling\.txt\?download=1$/);
      assert.equal(await download.failure(), null, String(standalone) + ' ' + text);
      assert.equal(fs.readFileSync(await download.path(), 'utf8'), content);
    }
    assert.equal(context.pages().length, 1);
    await frame.getByText('Copy', { exact: true }).click();
    assert.deepEqual(await root.evaluate(() => (window as any).copied), ['NotAllowedError', ...Array(8).fill('undefined'), 'NotAllowedError']);
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'sample');
    await frame.getByText('Full', { exact: true }).click();
    assert.equal(await root.evaluate(async () => {
      await (window as any).fullscreen;
      return document.fullscreenElement?.tagName;
    }), 'VIDEO');
    await page.evaluate(() => document.exitFullscreen());
  }
});

it('authenticated Console shares page state and receives standalone choices in the issue composer', async t => {
  const preview = await authenticatedPreview(t, '<!doctype html><h1>Decision report</h1>');
  if (!preview) return;
  const { page, context, selector, url, file } = preview;
  // The bridge marks the root only after the host challenge. A mounted but blank frame must fail.
  const frame = page.frameLocator(selector);
  const heading = frame.locator('html[data-leaf-embedded="1"] h1');
  await heading.waitFor({ state: 'visible' });
  assert.equal(await heading.innerText(), 'Decision report');
  assert.deepEqual(await heading.evaluate(() => [location.href, self.origin, document.referrer]), ['about:srcdoc', 'null', '']);
  assert.match(await frame.locator('meta[data-leaf-artifact-csp]').getAttribute('content'), /connect-src 'none'/);
  // Exercise the real opaque iframe, including the host binding for a srcDoc preview.
  const saved = await heading.evaluate(() => (window as any).leafBridge.setPageState({ sort: 'date' }, { expectedRevision: 0 }));
  assert.equal(saved.ok, true);
  assert.equal(saved.revision, 1);
  const state = await context.request.get(url + '/state?issueId=I1');
  assert.deepEqual(await state.json(), { ok: true, state: { sort: 'date' }, revision: 1 });
  fs.writeFileSync(file, '<!doctype html><h1>Updated decision</h1><button data-leaf-choice="plan">Plan A</button><script>window.initialState = window.leafBridge.getPageState()</script>');
  const more = page.getByRole('button', { name: '更多操作', exact: true }).and(page.locator('[data-artifact-more]'));
  await more.click();
  await page.getByRole('menuitem', { name: '刷新预览' }).click();
  await heading.filter({ hasText: 'Updated decision' }).waitFor({ state: 'visible' });
  assert.deepEqual(await heading.evaluate(() => (window as any).initialState), await state.json());
  assert.equal(await page.locator('[data-artifacts-pane] :is([data-open-requests-strip],[data-artifacts-followup-bar],textarea)').count(), 0);
  const composer = page.locator('[data-chat-pane] textarea');
  await composer.fill('private note');
  await page.waitForFunction((key: string) => localStorage.getItem(key) === 'private note', draftKeyForIssue('I1'));
  const tab = await context.newPage();
  tab.setDefaultTimeout(10_000);
  await tab.goto(url + '?standalone=1&issueId=I1');
  const standalone = tab.frameLocator('iframe').locator('html[data-leaf-embedded="1"] h1');
  assert.deepEqual(await standalone.evaluate(() => (window as any).initialState), await state.json());
  const stale = await standalone.evaluate(() => (window as any).leafBridge.setPageState({ sort: 'name' }, { expectedRevision: 0 }));
  assert.deepEqual(stale, { ok: false, conflict: true, revision: 1, state: { sort: 'date' } });
  const relay = tab.locator('#workbenchRelay');
  await relay.waitFor({ state: 'visible' });
  assert.equal(await tab.locator('#replyEditor').inputValue(), 'private note');
  await tab.frameLocator('iframe').locator('[data-leaf-choice]').click();
  await relay.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-chat-pane] textarea')?.value === 'Plan A\nprivate note');
  await composer.fill('');
  await relay.waitFor({ state: 'hidden' });
  await tab.frameLocator('iframe').locator('[data-leaf-choice][aria-pressed="false"]').waitFor();
});

it('authenticated Console and standalone share saved annotations and a single reply block', async t => {
  const preview = await authenticatedPreview(t, '<!doctype html><p>Review this passage</p>');
  if (!preview) return;
  const { page, context, selector, url } = preview;
  const tab = await context.newPage();
  tab.setDefaultTimeout(10_000);
  await tab.goto(url + '?standalone=1&issueId=I1');
  await tab.locator('iframe:not([inert])').waitFor();
  const frame = page.frameLocator(selector);
  const rail = page.locator('[data-artifact-annotation-rail]');
  await frame.locator('html[data-leaf-embedded="1"] p').click({ clickCount: 3 });
  await frame.locator('[data-leaf-sel-annotation]').click();
  await rail.locator('textarea').fill('From Console');
  await rail.getByText('保存', { exact: true }).click();
  await tab.locator('#annotationToggle').waitFor();
  await tab.frameLocator('iframe').locator('p').click({ position: { x: 12, y: 10 } });
  await tab.locator('article[aria-current="true"]').getByText('From Console').waitFor();
  await tab.getByText('编辑', { exact: true }).click();
  await tab.locator('#annotationEditor').fill('From standalone');
  await tab.getByText('保存', { exact: true }).click();
  const card = rail.locator('[data-annotation-id]');
  if (await page.locator('[data-annotation-capsule]').isVisible()) await page.locator('[data-annotation-capsule]').click();
  await card.getByText('From standalone').waitFor();
  await rail.getByText('带入回复框').click();
  await tab.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('#replyEditor')?.value.includes('From standalone'));
  const packed = await tab.locator('#replyEditor').inputValue();
  await tab.locator('#annotationPack').click();
  assert.equal(await tab.locator('#replyEditor').inputValue(), packed);
  await card.hover();
  await card.getByText('删除', { exact: true }).click();
  await tab.locator('#annotationToggle').waitFor({ state: 'hidden' });
});

it('sandboxed picks and quotes update only the originating issue draft after restore', async t => {
  const gw = await startGatewayStack({
    createWorkDir: true,
    seed(db, { workDir }) {
      const file = path.join(workDir, 'decision.html'), now = Date.now();
      fs.writeFileSync(file, '<!doctype html><html><head></head><body>Untrusted decision</body></html>');
      db.raw.prepare("INSERT INTO actors (id,name,kind,status,updated_at) VALUES ('agent1','Master','root','idle',?)").run(now);
      db.raw.prepare("INSERT INTO issues (id,num,title,body,status,priority,assignee_id,created_at,updated_at,meta) VALUES ('I2',2,'Choice',?,'doing',1,'agent1',?,?,'{}')").run('![['+file+']]', now, now);
      db.raw.prepare("INSERT INTO deliverables (source_kind,source_id,file_n,file_path,file_name,file_format,file_role,message_id,from_actor,at,from_feed,title,human_exposed_at,removed_from_source) VALUES ('issue','I2',0,?,'decision.html','html','embed','body:I2','agent1',?,0,'Choice',?,0)").run(file, now, now);
    },
  });
  t.after(gw.cleanup);
  const url = gw.baseUrl + '/api/deliverables/' + encodeURIComponent(path.join(gw.workDir, 'decision.html')) + '/1/page';
  const etag = (await fetch(url)).headers.get('etag')!;
  const view = await fetch(url+'?standalone=1', { headers: { 'If-None-Match': etag } });
  assert.equal(view.status, 200);
  assert.match(view.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  const html = await view.text();
  assert.doesNotMatch(html, /Untrusted decision/);
  assert.match(html, /sandbox="allow-scripts allow-downloads allow-modals"/);
  const child = await fetch(url+'?frame=1', { headers: { 'If-None-Match': etag } });
  assert.equal(child.status, 200);
  assert.match(child.headers.get('content-security-policy')!, /^sandbox allow-scripts allow-downloads allow-modals;.*connect-src 'none'/);
  const page = await child.text();
  assert.match(page, /data-leaf-sel-quote/);
  assert.match(page, /Untrusted decision/);

  // Exercise both HTTP scripts with explicit opaque-origin MessageEvent delivery.
  const host: any = {}, listeners: any = {};
  const parent = { postMessage: (data: unknown) => host.onmessage({ data, origin: 'null', source: win }) };
  const win: any = {
    parent, addEventListener: (type: string, fn: Function) => { listeners[type] = fn; },
    postMessage: (data: unknown) => listeners.message({ data, source: parent }),
  };
  vm.runInNewContext(page.match(/<script>([\s\S]*?)<\/script>/)![1]!, {
    window: win, navigator: {}, document: { documentElement: { setAttribute() {} }, addEventListener() {} },
  });
  const iframe: any = { contentWindow: win }, localStorage = storageArea();
  const relay = { hidden: true };
  const cookie = view.headers.get('set-cookie')!.split(';')[0]!;
  const requests: Promise<unknown>[] = [];
  const context = vm.createContext({
    window: host, location: new URL(url), localStorage, crypto, navigator: {}, setTimeout() {},
    document: { activeElement: iframe, querySelector: (tag: string) => tag === 'iframe' ? iframe : tag === '#workbenchRelay' ? relay : null },
    fetch: (target: string, init: RequestInit) => {
      assert.equal(target, url + '/state?part=draft&issueId=I2');
      const request = fetch(target, { ...init, headers: { ...init.headers, Origin: gw.baseUrl, Cookie: cookie } });
      requests.push(request.then(r => r.clone().text()));
      return request;
    },
  });
  vm.runInContext(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]!, context);
  iframe.onload();
  const bridge = win.leafBridge;
  assert.ok(bridge.isConnected());
  assert.equal(iframe.inert, true);
  assert.equal((await bridge.appendDraft('pending')).error, 'restoring');
  await Promise.all(requests);
  assert.equal(iframe.inert, false);
  const draftKey = draftKeyForIssue('I2');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: localStorage });
  t.after(() => Reflect.deleteProperty(globalThis, 'localStorage'));
  assert.equal((await bridge.toggleDraftItem('a','A',{ group:'c' })).selected, true);
  assert.equal((await bridge.toggleDraftItem('a','A',{ group:'c' })).selected, false);
  assert.equal(relay.hidden, true);
  await bridge.toggleDraftItem('a','A',{ group:'c' });
  await bridge.toggleDraftItem('b','B',{ group:'c' });
  const quote = { leaf: 'draft', mode: 'append', quote: true, text: '原文', id: 'quote' };
  const key = vm.runInContext('key', context);
  host.onmessage({ data: { ...quote, key }, source: {}, origin: 'null' });
  host.onmessage({ data: { ...quote, key: 'wrong' }, source: win, origin: 'null' });
  assert.equal(readDraftState(draftKey).text, 'B');
  parent.postMessage({ ...quote, key });
  assert.equal((await bridge.appendDraft('备注')).status, 'appended');
  assert.equal(readDraftState(draftKey).text, 'B\n关于交付物「decision.html」中的这段内容：\n> 原文\n备注');
  assert.equal(relay.hidden, false);
  await Promise.all(requests);
});

it('standalone viewer syncs outer data-theme, includes resolved theme in challenge, and pushes live storage & media updates', () => {
  const localStorage = storageArea();
  localStorage.setItem('leaf.theme', 'dark');
  localStorage.setItem('leaf.skin', 'ink');
  const rootAttrs = new Map<string, string>();
  const documentElement = {
    setAttribute: (k: string, v: string) => { rootAttrs.set(k, v); },
    getAttribute: (k: string) => rootAttrs.get(k) ?? null,
  };
  const mediaListeners: Array<() => void> = [];
  const mq = {
    matches: false,
    addEventListener: (_ev: string, fn: () => void) => { mediaListeners.push(fn); },
  };
  const messages: Array<Record<string, unknown>> = [];
  const child = { postMessage: (m: Record<string, unknown>) => { messages.push(structuredClone(m)); } };
  const frame: any = { contentWindow: child };
  const host: any = {
    localStorage,
    matchMedia: (q: string) => (q === '(prefers-color-scheme: dark)' ? mq : { matches: false }),
  };
  const document = {
    documentElement,
    activeElement: frame,
    querySelector: (tag: string) => (tag === 'iframe' ? frame : { value: '' }),
  };
  const getComputedStyle = () => ({ getPropertyValue: (name: string) => name === '--accent' ? '#123456' : '' });
  const location = new URL('https://gateway.test/api/deliverables/doc.html/1/page?standalone=1');
  // Unscoped (read-only / ambiguous) standalone view must still read leaf.theme without touching draft storage.
  const script = deliverableView().buffer.toString().match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]!;
  vm.runInNewContext(script, { window: host, localStorage, document, getComputedStyle, navigator: {}, location, URL, crypto, setTimeout() {} });

  // Outer root gets data-theme synchronously before iframe loads.
  assert.equal(documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(messages.length, 0);

  frame.onload();
  assert.equal(messages.length, 1);
  const key = String(messages[0]!.key);
  assert.equal(messages[0]!.leaf, 'challenge');
  assert.equal(messages[0]!.theme, 'dark');
  assert.equal(messages[0]!.skin, 'ink');
  assert.equal((messages[0]!.tokens as Record<string, string>)['--accent'], '#123456');
  assert.equal(documentElement.getAttribute('data-skin'), 'ink');

  // OS dark flip while explicit leaf.theme="dark" stays dark and posts no redundant message.
  mq.matches = true;
  for (const fn of mediaListeners) fn();
  assert.equal(documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(messages.length, 1);

  // Console switches leaf.theme -> "light" while OS is dark: both outer shell and iframe switch to light.
  localStorage.setItem('leaf.theme', 'light');
  host.onstorage({ key: 'leaf.theme', storageArea: localStorage });
  assert.equal(documentElement.getAttribute('data-theme'), 'light');
  assert.deepEqual(messages.at(-1), { leaf: 'theme', key, skin: 'ink', theme: 'light', tokens: { '--accent': '#123456' } });

  // Console switches leaf.theme -> "system" while OS is dark: resolves to dark and pushes { leaf: 'theme', theme: 'dark' }.
  localStorage.setItem('leaf.theme', 'system');
  host.onstorage({ key: 'leaf.theme', storageArea: localStorage });
  assert.equal(documentElement.getAttribute('data-theme'), 'dark');
  assert.deepEqual(messages.at(-1), { leaf: 'theme', key, skin: 'ink', theme: 'dark', tokens: { '--accent': '#123456' } });

  // Live OS prefers-color-scheme flip dark -> light under "system" updates outer shell and pushes to iframe.
  mq.matches = false;
  for (const fn of mediaListeners) fn();
  assert.equal(documentElement.getAttribute('data-theme'), 'light');
  assert.deepEqual(messages.at(-1), { leaf: 'theme', key, skin: 'ink', theme: 'light', tokens: { '--accent': '#123456' } });
  localStorage.setItem('leaf.skin', 'swiss');
  host.onstorage({ key: 'leaf.skin', storageArea: localStorage });
  assert.equal(documentElement.getAttribute('data-skin'), 'swiss');
  assert.equal(messages.at(-1)?.skin, 'swiss');
});

it('standaloneSkin accepts all four calibrated skins and falls back to estuary with matching CSS rules', () => {
  for (const skin of ['estuary', 'linen', 'slate', 'iris']) {
    assert.equal(standaloneSkin(skin), skin);
    const html = deliverableView(null, null, 'Check', skin).buffer.toString();
    assert.ok(html.includes(`data-skin="${skin}"`), `missing data-skin="${skin}"`);
    if (skin !== 'estuary') {
      assert.ok(html.includes(`:root[data-skin="${skin}"]{`), `missing light CSS for ${skin}`);
      assert.ok(html.includes(`:root[data-skin="${skin}"][data-theme="dark"]{`), `missing dark CSS for ${skin}`);
    }
  }
  for (const bad of [null, undefined, '', 'wada', 'ink', 'swiss', '<script>']) {
    assert.equal(standaloneSkin(bad), 'estuary');
  }
});

it('Chromium dark mode and Console leaf.theme="dark"/"light" keep Console embed, ?standalone=1, and ?frame=1 visually identical', async t => {
  const chromium = isLocalChromiumAvailable();
  if (!chromium.available) return t.skip('[CAPABILITY_SKIP] ' + chromium.reason);
  const consoleDistDir = resolveConsoleDistDir(undefined, undefined, {});
  const gw = await startGatewayStack({
    createWorkDir: true,
    gatewayOptions: consoleDistDir ? { consoleDistDir } : {},
  });
  t.after(gw.cleanup);
  const file = path.join(gw.workDir, 'theme-check.html'), now = Date.now();
  fs.writeFileSync(
    file,
    '<!doctype html><html><head><title>Theme Check</title><style>h1{color:rgb(4,5,6)}@media (prefers-color-scheme: dark){h1{color:rgb(1,2,3)}}</style></head><body><h1>Dark Theme Report</h1><p>Body copy</p></body></html>',
  );
  gw.db.raw.prepare("INSERT INTO actors (id,name,kind,status,updated_at) VALUES ('agent1','Master','root','idle',?)").run(now);
  gw.db.raw.prepare(`INSERT INTO issues (id,num,title,body,status,assignee_id,created_at,updated_at,owner_exposed_at)
    VALUES ('I5274',5274,'Theme',?,'doing','agent1',?,?,?)`).run('![[' + file + ']]', now, now, now);
  gw.db.raw.prepare(`INSERT INTO deliverables (source_kind,source_id,file_n,file_path,file_name,file_format,file_role,
    message_id,from_actor,at,from_feed,title,human_exposed_at,removed_from_source)
    VALUES ('issue','I5274',0,?,'theme-check.html','html','embed','body:I5274','agent1',?,0,'Theme',?,0)`)
    .run(file, now, now);

  const pageUrl = gw.baseUrl + '/api/deliverables/' + encodeURIComponent(file) + '/1/page';
  const standaloneUrl = pageUrl + '?standalone=1&issueId=I5274';
  const frameUrl = pageUrl + '?frame=1';

  const { browser } = await launchLocalChromium({ headless: true });
  t.after(() => closeBrowserWithTimeout(browser));

  const readOuterTheme = (page: any) =>
    page.evaluate(() => ({
      dataTheme: document.documentElement.getAttribute('data-theme'),
      bodyBg: getComputedStyle(document.body).backgroundColor,
      frameBg: getComputedStyle(document.querySelector('iframe')!).backgroundColor,
      colorScheme: getComputedStyle(document.documentElement).colorScheme,
    }));

  const readFrameTheme = (target: any) =>
    target.locator('body').evaluate((body: HTMLElement) => {
      const root = body.ownerDocument.documentElement;
      const rootCs = getComputedStyle(root);
      return {
        embedded: root.getAttribute('data-leaf-embedded'),
        dataTheme: root.getAttribute('data-theme'),
        sheet: rootCs.getPropertyValue('--sheet').trim(),
        bodyBg: getComputedStyle(body).backgroundColor,
        headingColor: getComputedStyle(body.querySelector('h1')!).color,
      };
    });

  // 1. System dark mode (prefers-color-scheme: dark, no explicit leaf.theme): ?frame=1 and ?standalone=1 must match 100%.
  {
    const darkCtx = await browser.newContext({ colorScheme: 'dark', viewport: { width: 1280, height: 800 } });
    const directFramePage = await darkCtx.newPage();
    await directFramePage.goto(frameUrl);
    const directSnap = await readFrameTheme(directFramePage);
    assert.equal(directSnap.embedded, null);
    assert.equal(directSnap.sheet, 'rgb(29 31 31)');
    assert.equal(directSnap.bodyBg, 'rgb(29, 31, 31)');
    assert.equal(directSnap.headingColor, 'rgb(1, 2, 3)');

    // Even if a legacy host sends challenge WITHOUT theme, data-leaf-embedded="1" must NOT strip dark tokens.
    await directFramePage.evaluate(() => {
      window.postMessage({ leaf: 'challenge', key: 'legacy-no-theme', quote: true }, '*');
    });
    const legacyEmbeddedSnap = await readFrameTheme(directFramePage);
    assert.equal(legacyEmbeddedSnap.embedded, '1');
    assert.equal(legacyEmbeddedSnap.dataTheme, 'dark');
    assert.equal(legacyEmbeddedSnap.sheet, 'rgb(29 31 31)');
    assert.equal(legacyEmbeddedSnap.bodyBg, 'rgb(29, 31, 31)');

    const standalonePage = await darkCtx.newPage();
    await standalonePage.goto(standaloneUrl);
    const frame = standalonePage.frameLocator('iframe');
    await frame.locator('html[data-leaf-embedded="1"] h1').waitFor({ state: 'visible' });

    const outerDark = await readOuterTheme(standalonePage);
    const innerDark = await readFrameTheme(frame);
    assert.equal(outerDark.dataTheme, 'dark');
    assert.equal(outerDark.colorScheme, 'dark');
    assert.equal(outerDark.bodyBg, 'rgb(29, 31, 31)');
    assert.equal(outerDark.frameBg, 'rgb(29, 31, 31)');
    assert.equal(innerDark.embedded, '1');
    assert.equal(innerDark.dataTheme, 'dark');
    assert.ok([directSnap.sheet, '#1D1F1F'].includes(innerDark.sheet));
    assert.equal(innerDark.bodyBg, directSnap.bodyBg);
    assert.equal(innerDark.headingColor, directSnap.headingColor);

    if (consoleDistDir) {
      const consolePage = await darkCtx.newPage();
      consolePage.setDefaultTimeout(10_000);
      await consolePage.addInitScript(() => {
        if (window === window.top) localStorage.setItem('leaf.onboarding.dismissed.user', '1');
      });
      await consolePage.goto(gw.baseUrl + '/issue/I5274');
      await consolePage.locator('[data-ref-action="open-pane"]').click();
      const consoleFrame = consolePage.frameLocator('[data-artifact-html] iframe');
      await consoleFrame.locator('html[data-leaf-embedded="1"][data-theme="dark"] h1').waitFor({ state: 'visible' });
      const consoleEmbedDark = await readFrameTheme(consoleFrame);
      assert.equal(consoleEmbedDark.dataTheme, 'dark');
      assert.equal(consoleEmbedDark.bodyBg, innerDark.bodyBg);
      await consolePage.close();
    }

    // Explicit leaf.theme="light" under system dark mode forces both outer chrome and inner iframe to light.
    const tab2 = await darkCtx.newPage();
    await tab2.goto(standaloneUrl);
    await tab2.evaluate(() => localStorage.setItem('leaf.theme', 'light'));
    await standalonePage.waitForFunction(() => document.documentElement.getAttribute('data-theme') === 'light');
    await frame.locator('html[data-leaf-embedded="1"][data-theme="light"] h1').waitFor({ state: 'visible' });
    const outerForcedLight = await readOuterTheme(standalonePage);
    const innerForcedLight = await readFrameTheme(frame);
    assert.equal(outerForcedLight.bodyBg, 'rgb(252, 252, 252)');
    assert.equal(outerForcedLight.frameBg, 'rgb(252, 252, 252)');
    assert.ok(['rgb(252 252 252)', '#FCFCFC'].includes(innerForcedLight.sheet));
    assert.equal(innerForcedLight.bodyBg, 'rgb(252, 252, 252)');
    assert.equal(innerForcedLight.headingColor, 'rgb(4, 5, 6)');

    await darkCtx.close();
  }

  // 2. System light mode + explicit Console dark preference (localStorage["leaf.theme"] = "dark") + live prefers-color-scheme flip.
  {
    const lightCtx = await browser.newContext({ colorScheme: 'light', viewport: { width: 1280, height: 800 } });
    await lightCtx.addInitScript(() => {
      try {
        if (window === window.top && !localStorage.getItem('leaf.theme')) {
          localStorage.setItem('leaf.theme', 'dark');
        }
      } catch {}
    });
    const standalonePage = await lightCtx.newPage();
    await standalonePage.goto(standaloneUrl);
    const frame = standalonePage.frameLocator('iframe');
    await frame.locator('html[data-leaf-embedded="1"][data-theme="dark"] h1').waitFor({ state: 'visible' });

    const outerExplicitDark = await readOuterTheme(standalonePage);
    const innerExplicitDark = await readFrameTheme(frame);
    assert.equal(outerExplicitDark.dataTheme, 'dark');
    assert.equal(outerExplicitDark.colorScheme, 'dark');
    assert.equal(outerExplicitDark.bodyBg, 'rgb(29, 31, 31)');
    assert.equal(outerExplicitDark.frameBg, 'rgb(29, 31, 31)');
    assert.equal(innerExplicitDark.dataTheme, 'dark');
    assert.ok(['rgb(29 31 31)', '#1D1F1F'].includes(innerExplicitDark.sheet));
    assert.equal(innerExplicitDark.bodyBg, 'rgb(29, 31, 31)');

    // Switch another tab to leaf.theme="system", then toggle OS prefers-color-scheme light -> dark live.
    const tab2 = await lightCtx.newPage();
    await tab2.goto(standaloneUrl);
    await tab2.evaluate(() => localStorage.setItem('leaf.theme', 'system'));
    await standalonePage.waitForFunction(() => document.documentElement.getAttribute('data-theme') === 'light');
    await frame.locator('html[data-leaf-embedded="1"][data-theme="light"] h1').waitFor({ state: 'visible' });
    assert.equal((await readFrameTheme(frame)).bodyBg, 'rgb(252, 252, 252)');

    await standalonePage.emulateMedia({ colorScheme: 'dark' });
    await standalonePage.waitForFunction(() => document.documentElement.getAttribute('data-theme') === 'dark');
    await frame.locator('html[data-leaf-embedded="1"][data-theme="dark"] h1').waitFor({ state: 'visible' });
    assert.equal((await readOuterTheme(standalonePage)).frameBg, 'rgb(29, 31, 31)');
    assert.equal((await readFrameTheme(frame)).bodyBg, 'rgb(29, 31, 31)');

    await lightCtx.close();
  }
});

it('serves an HTML password sign-in gate on browser deliverable navigations under requireAuth while keeping 401 JSON for API/XHR callers', async t => {
  const passphrase = 'deliverable-gate-secret';
  const gw = await startGatewayStack({
    createWorkDir: true,
    gatewayOptions: { requireAuth: true, authPassphrase: passphrase },
  });
  t.after(gw.cleanup);

  const htmlFile = path.join(gw.workDir, 'mobile-review.html');
  const rawFile = path.join(gw.workDir, 'summary.md');
  fs.writeFileSync(htmlFile, '<!doctype html><p>Confidential Review Body</p>');
  fs.writeFileSync(rawFile, '# Confidential Summary');
  const pageUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(htmlFile)}/1/page`;
  const standaloneUrl = `${pageUrl}?standalone=1`;
  const rawUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(rawFile)}/1/raw`;

  // 1. Browser HTML navigations (?standalone=1 or Accept: text/html) get 401 text/html sign-in gate without leaking file content/paths.
  for (const [target, headers] of [
    [standaloneUrl, { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }],
    [standaloneUrl, {}],
    [pageUrl, { Accept: 'text/html,application/xhtml+xml' }],
    [rawUrl, { Accept: 'text/html,application/xhtml+xml' }],
  ] as const) {
    const res = await fetch(target, { headers });
    assert.equal(res.status, 401, `expected 401 on ${target}`);
    assert.match(res.headers.get('content-type') ?? '', /^text\/html;\s*charset=utf-8/i);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    const body = await res.text();
    assert.match(body, /<form id="signin-form"/);
    assert.match(body, /type="password"/);
    assert.doesNotMatch(body, /Confidential Review Body|Confidential Summary|mobile-review\.html/);
  }

  // 2. HEAD on HTML navigation returns 401 text/html with empty body.
  const headRes = await fetch(standaloneUrl, { method: 'HEAD', headers: { Accept: 'text/html' } });
  assert.equal(headRes.status, 401);
  assert.match(headRes.headers.get('content-type') ?? '', /^text\/html/i);
  assert.equal(await headRes.text(), '');

  // 3. API / XHR / fetch / invalid-token / inner ?frame=1 requests keep raw 401 application/json.
  for (const [target, headers] of [
    [standaloneUrl, { 'X-Requested-With': 'XMLHttpRequest', Accept: 'text/html' }],
    [standaloneUrl, { 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty', Accept: 'text/html' }],
    [standaloneUrl, { 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'same-origin', Accept: 'text/html' }],
    [standaloneUrl, { 'Sec-Fetch-Dest': 'empty', Accept: 'text/html' }],
    [standaloneUrl, { Accept: 'application/json' }],
    [standaloneUrl, { Authorization: 'Bearer wrong-token', Accept: 'text/html' }],
    [`${pageUrl}?frame=1`, { Accept: 'text/html' }],
    [pageUrl, {}],
    [rawUrl, {}],
  ] as const) {
    const res = await fetch(target, { headers });
    assert.equal(res.status, 401, `expected 401 JSON on ${target}`);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/i);
    const json = (await res.json()) as { ok?: boolean; code?: string };
    assert.equal(json.ok, false);
    assert.equal(json.code, 'signin');
  }

  // 4. Execute the sign-in gate script in a VM: bad passphrase shows error; valid passphrase posts to /api/session, sets cookie, reloads, and unlocks deliverable.
  const gateHtml = await (await fetch(standaloneUrl, { headers: { Accept: 'text/html' } })).text();
  const gateScript = gateHtml.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]!;
  let submitHandler: ((ev: { preventDefault(): void }) => Promise<void>) | undefined;
  let reloaded = 0;
  let capturedCookie = '';
  const els: Record<string, any> = {
    'signin-form': { addEventListener: (_: string, fn: any) => { submitHandler = fn; } },
    passphrase: { value: '', focus() {}, select() {} },
    'submit-btn': { disabled: false, textContent: '登录并查看' },
    'error-msg': { hidden: true, textContent: '' },
  };
  vm.runInNewContext(gateScript, {
    document: {
      documentElement: { setAttribute() {} },
      getElementById: (id: string) => els[id],
    },
    localStorage: storageArea(),
    location: Object.assign(new URL(standaloneUrl), { reload: () => { reloaded += 1; } }),
    fetch: async (target: string, init: RequestInit) => {
      assert.equal(target, `${gw.baseUrl}/api/session`);
      const res = await fetch(target, { ...init, headers: { ...(init.headers as Record<string, string>), Origin: gw.baseUrl } });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) capturedCookie = setCookie.split(';')[0]!;
      return res;
    },
  });
  assert.ok(submitHandler);

  els.passphrase.value = 'wrong-passphrase';
  await submitHandler!({ preventDefault() {} });
  assert.equal(reloaded, 0);
  assert.equal(els['error-msg'].hidden, false);
  assert.match(els['error-msg'].textContent, /口令/);

  els.passphrase.value = passphrase;
  await submitHandler!({ preventDefault() {} });
  assert.equal(reloaded, 1);
  assert.ok(capturedCookie.startsWith('leaf_session='));

  const unlocked = await fetch(standaloneUrl, { headers: { Cookie: capturedCookie, Accept: 'text/html' } });
  assert.equal(unlocked.status, 200);
  const unlockedHtml = await unlocked.text();
  assert.match(unlockedHtml, /<title>mobile-review\.html<\/title>/);
  assert.match(unlockedHtml, /sandbox="allow-scripts allow-downloads allow-modals"/);
});

it('standalone review gates clipboard writes even with native support and sets an escaped title', async t => {
  const gw = await startGatewayStack({
    createWorkDir: true,
    seed(db, { workDir }) {
      const file = path.join(workDir, 'labeled-report.html');
      const now = Date.now();
      fs.writeFileSync(file, '<!doctype html><html><body><p>Report content</p></body></html>');
      db.raw.prepare("INSERT INTO actors (id,name,kind,status,updated_at) VALUES ('agent1','Master','root','idle',?)").run(now);
      db.raw.prepare(
        "INSERT INTO issues (id,num,title,body,status,priority,assignee_id,created_at,updated_at,owner_exposed_at,meta) VALUES ('I7',7,'Architecture Plan',?,'doing',1,'agent1',?,?,?,'{}')",
      ).run(`![[${file}|Q4 评审 <script>x</script>]]`, now, now, now);
      db.raw.prepare(
        `INSERT INTO deliverables (source_kind,source_id,file_n,file_path,file_name,file_format,file_role,message_id,from_actor,at,from_feed,title,human_exposed_at,removed_from_source)
         VALUES ('issue','I7',0,?,'labeled-report.html','html','embed','body:I7','agent1',?,0,'Q4 评审 <script>x</script>',?,0)`,
      ).run(file, now, now);
    },
  });
  t.after(gw.cleanup);

  const file = path.join(gw.workDir, 'labeled-report.html');
  const url = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(file)}/1/page`;
  const standaloneHtml = await (await fetch(`${url}?standalone=1&issueId=I7`)).text();
  // Dynamic <title> uses escaped deliverable title/label rather than hardcoded "交付物回复"
  assert.match(standaloneHtml, /<title>Q4 评审 &lt;script&gt;x&lt;\/script&gt;<\/title>/);
  assert.equal(standaloneHtml.includes('<script>x</script>'), false);
  assert.match(standaloneHtml, /sandbox="allow-scripts allow-downloads allow-modals"/);

  // Unbound file falls back to verified filename
  const unboundFile = path.join(gw.workDir, 'standalone-notes.html');
  fs.writeFileSync(unboundFile, '<!doctype html><p>Notes</p>');
  const unboundHtml = await (await fetch(`${gw.baseUrl}/api/deliverables/${encodeURIComponent(unboundFile)}/1/page?standalone=1`)).text();
  assert.match(unboundHtml, /<title>standalone-notes\.html<\/title>/);

  // Execute the actual injected bridge and standalone host together.
  const frameRes = await fetch(`${url}?frame=1`);
  assert.equal(frameRes.status, 200);
  assert.match(frameRes.headers.get('content-security-policy') ?? '', /^sandbox allow-scripts allow-downloads allow-modals;/);
  const frameHtml = await frameRes.text();
  const childScripts = [...frameHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  const nativeWrites: string[] = [];
  const host: any = {};
  const childListeners: Record<string, Function[]> = {};
  const parentProxy = { postMessage: (data: unknown) => host.onmessage({ data, origin: 'null', source: childWin }) };
  const childWin: any = {
    parent: parentProxy,
    navigator: { clipboard: { writeText: async (s: string) => { nativeWrites.push(s); } } },
    addEventListener: (type: string, fn: Function) => { (childListeners[type] ??= []).push(fn); },
    postMessage: (data: unknown) => {
      for (const fn of childListeners.message ?? []) fn({ data, source: parentProxy });
    },
  };
  const childCtx = vm.createContext({
    window: childWin,
    DOMException,
    navigator: childWin.navigator,
    document: { documentElement: { setAttribute() {} }, addEventListener() {} },
    setTimeout,
    clearTimeout,
  });
  for (const src of childScripts) vm.runInContext(src, childCtx);

  const copiedTexts: string[] = [];
  const iframeEl: any = { contentWindow: childWin };
  let activeElement: any = iframeEl;
  let userActive = true;
  const hostCtx = vm.createContext({
    window: host,
    location: new URL(`${url}?standalone=1&issueId=I7`),
    URL,
    URLSearchParams,
    crypto,
    navigator: {
      get userActivation() { return { isActive: userActive }; },
      clipboard: { writeText: async (text: string) => { copiedTexts.push(text); } },
    },
    setTimeout() {},
    document: {
      get activeElement() { return activeElement; },
      querySelector: (tag: string) => tag === 'iframe' ? iframeEl : null,
    },
  });
  vm.runInContext(standaloneHtml.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]!, hostCtx);
  iframeEl.onload();

  assert.equal(await childWin.leafBridge.copyText('snippet-1'), true);
  const write = (text: string) => childWin.navigator.clipboard.writeText(text);
  const denied = (error: unknown) => error instanceof DOMException && error.name === 'NotAllowedError';
  assert.equal(await write('snippet-2'), undefined);
  assert.deepEqual(copiedTexts, ['snippet-1', 'snippet-2']);

  // Reject copyText when frame is unfocused or user gesture is inactive
  userActive = false;
  assert.equal(await childWin.leafBridge.copyText('blocked-no-gesture'), false);
  await assert.rejects(write('blocked-no-gesture'), denied);
  userActive = true;
  activeElement = null;
  assert.equal(await childWin.leafBridge.copyText('blocked-unfocused'), false);
  assert.deepEqual(copiedTexts, ['snippet-1', 'snippet-2']);
  activeElement = iframeEl;
  await assert.rejects(write('x'.repeat(1_048_577)), denied);
  for (let i = 2; i < 8; i++) assert.equal(await write('ok'), undefined);
  await assert.rejects(write('rate-limited'), denied);
  assert.equal(copiedTexts.length, 8);
  assert.deepEqual(nativeWrites, []);
});

it('standalone read-only pages send readOnly challenge, reject draft mutations and forged gestureAt, and preserve standalone shell on relative HTML links', () => {
  const opened: string[][] = [];
  const posted: any[] = [];
  const events = new EventTarget();
  const host: any = { addEventListener: events.addEventListener.bind(events), open: (...args: string[]) => opened.push(args) };
  let key = '';
  const child = { postMessage: (m: any) => { posted.push(structuredClone(m)); if (m.leaf === 'challenge') key = m.key; } };
  const frame: any = { contentWindow: child };
  const document = { activeElement: frame, querySelector: (tag: string) => tag === 'iframe' ? frame : null };
  const navigator: any = { userActivation: { isActive: true } };
  const location = new URL('https://gateway.test/team/api/deliverables/deliverables%2FI7%2Findex.html/1/page?standalone=1');
  let now = 20_000;
  const FakeDate = class extends Date { static override now() { return now; } };

  // 1. Read-only standalone (origin=null -> canReply=false)
  const roScript = deliverableView(null).buffer.toString().match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]!;
  vm.runInNewContext(roScript, { window: host, document, navigator, location, URL, crypto, Date: FakeDate, setTimeout() {} });
  frame.onload();
  assert.equal(posted[0].readOnly, true);
  assert.equal(posted[0].quote, false);
  host.onmessage({ source: child, origin: 'null', data: { key, leaf: 'ready' } });
  host.onmessage({ source: child, origin: 'null', data: { key, leaf: 'draft', id: 'd-ro', mode: 'toggle', itemId: 'opt1', text: 'Plan A' } });
  assert.deepEqual(posted.at(-1), { leaf: 'draftResult', piplus: 'draftResult', key, id: 'd-ro', ok: false, status: 'rejected', error: 'read_only' });

  // 2. Writable standalone: forged gestureAt when unfocused is rejected; focused clicks preserve standalone shell
  const opened2: string[][] = [];
  const posted2: any[] = [];
  const events2 = new EventTarget();
  const host2: any = { addEventListener: events2.addEventListener.bind(events2), open: (...args: string[]) => opened2.push(args) };
  let key2 = '';
  const child2 = { postMessage: (m: any) => { posted2.push(structuredClone(m)); if (m.leaf === 'challenge') key2 = m.key; } };
  const frame2: any = { contentWindow: child2 };
  const doc2: any = { activeElement: frame2, querySelector: (tag: string) => tag === 'iframe' ? frame2 : { value: '', style: {}, scrollHeight: 60 } };
  const rwScript = deliverableView({ issue: { id: 'I7', status: 'doing' } }).buffer.toString().match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]!;
  vm.runInNewContext(rwScript, { window: host2, document: doc2, navigator, location, URL, crypto, Date: FakeDate, setTimeout() {} });
  frame2.onload();
  assert.equal(posted2[0].readOnly, false);
  assert.equal(posted2[0].quote, true);
  host2.onmessage({ source: child2, origin: 'null', data: { key: key2, leaf: 'ready' } });

  // Outer pointerdown leaves activeElement !== frame; forged gestureAt and >5.5s elapsed MUST BOTH be rejected.
  doc2.activeElement = {};
  events2.dispatchEvent(new Event('pointerdown'));
  now = 20_150;
  host2.onmessage({ source: child2, origin: 'null', data: { key: key2, leaf: 'openLink', url: '/api/deliverables/deliverables%2FI7%2Fother.html/1/page' } });
  host2.onmessage({ source: child2, origin: 'null', data: { key: key2, leaf: 'openLink', url: '/api/deliverables/deliverables%2FI7%2Fother.html/1/page', gestureAt: 20_100 } });
  now = 30_000;
  host2.onmessage({ source: child2, origin: 'null', data: { key: key2, leaf: 'openLink', url: '/api/deliverables/deliverables%2FI7%2Fother.html/1/page' } });
  assert.equal(opened2.length, 0);

  // Genuine focused iframe interaction is accepted and preserves standalone=1&issueId=I7.
  doc2.activeElement = frame2;
  host2.onmessage({ source: child2, origin: 'null', data: { key: key2, leaf: 'openLink', url: '/api/deliverables/deliverables%2FI7%2Fother.html/1/page' } });
  assert.deepEqual(opened2, [[
    'https://gateway.test/team/api/deliverables/deliverables%2FI7%2Fother.html/1/page?standalone=1&issueId=I7',
    '_blank',
    'noopener',
  ]]);
  // Sibling cap-scoped HTML URL is promoted to permanent standalone shell
  host2.onmessage({ source: child2, origin: 'null', data: { key: key2, leaf: 'openLink', url: '/team/api/deliverables/deliverables%2FI7%2Findex.html/1/page/v2.cap1/sibling.html' } });
  assert.deepEqual(opened2.at(-1), [
    'https://gateway.test/team/api/deliverables/deliverables%2FI7%2Fsibling.html/1/page?standalone=1&issueId=I7',
    '_blank',
    'noopener',
  ]);
});

it('standalone shell keeps both workbench links on the same issue with a scoped draft editor', () => {
  const html = deliverableView({ issue: { id: 'I7', status: 'doing' } }, { dbEpoch: 'e1', backup: false }, 'Review').buffer.toString();
  const style = html.match(/<style nonce="[^\"]+">([\s\S]*?)<\/style>/)?.[1] ?? '';
  assert.match(style, /font:14px\/1\.45 var\(--font-ui\)/);
  assert.match(style, /iframe\{[^}]*flex:1[^}]*border:0[^}]*width:100%[^}]*height:100%/);
  assert.match(html, /<textarea[^>]*placeholder="针对这份报告补充意见或直接追问…"/);
  assert.match(html, /<button[^>]*>带回工作台<\/button>/);
  assert.doesNotMatch(deliverableView(null).buffer.toString(), /<textarea|<footer/);
  assert.match(html, /sandbox="allow-scripts allow-downloads allow-modals"/);
  assert.match(html, /referrerpolicy="no-referrer"/);
  assert.match(html, /<header><a id="workbenchReturn" href="\/issue\/I7">返回工作台 · I7<\/a><\/header>/);
  assert.match(html, /<a id="workbenchRelay"[^>]*hidden>已同步草稿 · 回工作台发送<\/a>/);
});

it('Chromium floats the return link over the full-width page and grows the scoped draft editor', async t => {
  const chromium = isLocalChromiumAvailable();
  if (!chromium.available) return t.skip('[CAPABILITY_SKIP] ' + chromium.reason);
  const { gw, location, file, rows } = await openDecision();
  t.after(gw.cleanup);
  fs.writeFileSync(file, '<!doctype html><button data-leaf-choice="a">Plan A</button>');
  const { browser } = await launchLocalChromium({ headless: true });
  t.after(() => closeBrowserWithTimeout(browser));
  for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
    const mobile = viewport.width === 390;
    const page = await browser.newPage({ viewport, hasTouch: mobile });
    page.setDefaultTimeout(5_000);
    await page.goto(location.href);
    const frame = page.locator('iframe:not([inert])');
    await frame.waitFor();
    const expected = await frame.boundingBox();
    const back = page.locator('#workbenchReturn');
    const top = await back.boundingBox();
    assert.ok(expected && top && top.x > viewport.width / 2 && top.x + top.width <= viewport.width);
    assert.equal(expected.y, 0);
    assert.ok(top.y >= 0 && top.y + top.height < expected.height);
    assert.equal(await back.evaluate((el: HTMLElement) => getComputedStyle(el).position), 'fixed');
    assert.equal(expected.x, 0);
    assert.equal(expected.width, viewport.width);
    const footer = await page.locator('footer').boundingBox();
    assert.ok(footer && expected.y + expected.height <= footer.y);
    assert.equal(await back.getAttribute('href'), '/issue/I1');
    assert.equal(await page.locator('footer textarea:visible').count(), 1);
    assert.equal(await page.locator('#bringDraft').innerText(), '带回工作台');
    const relay = page.locator('#workbenchRelay');
    assert.equal(await relay.isVisible(), false);
    const choice = page.frameLocator('iframe').locator('[data-leaf-choice]');
    const pick = () => mobile ? choice.tap() : choice.click();
    await pick();
    await relay.waitFor({ state: 'visible' });
    assert.equal(await relay.innerText(), '已同步草稿 · 回工作台发送');
    assert.equal(await relay.getAttribute('href'), '/issue/I1');
    assert.deepEqual(await frame.boundingBox(), expected);
    const box = await relay.boundingBox();
    assert.ok(box && box.height >= 36 && box.x >= 0 && box.y >= 0);
    assert.ok(box.y >= footer.y && box.x + box.width <= viewport.width);
    await pick();
    await relay.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate((key: string) => localStorage.getItem(key), draftKeyForIssue('I1')), null);
    const editor = page.locator('#replyEditor');
    const height = () => editor.evaluate((el: HTMLElement) => el.offsetHeight);
    const initialHeight = await height();
    await editor.fill('line\n'.repeat(4));
    assert.ok(await height() > initialHeight);
    await editor.fill('line\n'.repeat(20));
    assert.equal(await height(), 192);
    assert.equal(await editor.evaluate((el: HTMLElement) => getComputedStyle(el).overflowY), 'auto');
    assert.deepEqual(await back.boundingBox(), top);
    await editor.fill('');
    assert.equal(await height(), initialHeight);
    await editor.fill('typed follow-up');
    assert.equal(await height(), initialHeight);
    await relay.waitFor({ state: 'visible' });
    assert.equal(await page.evaluate((key: string) => localStorage.getItem(key), draftKeyForIssue('I1')), 'typed follow-up');
    for (const skin of ['estuary', 'linen', 'slate', 'iris', 'swiss']) {
      const radii = await page.evaluate((skin: string) => {
        localStorage.setItem('leaf.skin', skin);
        localStorage.setItem('leaf.theme', 'dark');
        window.dispatchEvent(new StorageEvent('storage', { key: 'leaf.skin' }));
        return ['#workbenchReturn', '#replyEditor', '#workbenchRelay'].map(id => getComputedStyle(document.querySelector(id)!).borderRadius);
      }, skin);
      assert.deepEqual(radii, Array(3).fill(skin === 'swiss' ? '0px' : '7px'));
    }
    await page.close();
  }
  assert.deepEqual(rows(), []);
});

it('standalone draftResult posts status/error parity matching Console FrameHost for append, replace_block, and rejections', async t => {
  const { gw, location } = await openDecision();
  t.after(gw.cleanup);
  const viewer = await openViewer(location);

  viewer.post({ leaf: 'draft', id: 'd-replace-1', mode: 'replace_block', text: '方案 A' });
  const replaceFirstRes = viewer.messages.find(m => m.leaf === 'draftResult' && m.id === 'd-replace-1');
  assert.deepEqual(replaceFirstRes, {
    leaf: 'draftResult',
    piplus: 'draftResult',
    key: viewer.messages[0].key,
    id: 'd-replace-1',
    ok: true,
    status: 'appended',
  });

  viewer.post({ leaf: 'draft', id: 'd-replace-2', mode: 'replace_block', text: '方案 B' });
  const replaceSecondRes = viewer.messages.find(m => m.leaf === 'draftResult' && m.id === 'd-replace-2');
  assert.deepEqual(replaceSecondRes, {
    leaf: 'draftResult',
    piplus: 'draftResult',
    key: viewer.messages[0].key,
    id: 'd-replace-2',
    ok: true,
    status: 'replaced',
  });

  viewer.post({ leaf: 'draft', id: 'd-append', mode: 'append', text: '补充意见' });
  const appendRes = viewer.messages.find(m => m.leaf === 'draftResult' && m.id === 'd-append');
  assert.deepEqual(appendRes, {
    leaf: 'draftResult',
    piplus: 'draftResult',
    key: viewer.messages[0].key,
    id: 'd-append',
    ok: true,
    status: 'appended',
  });

  viewer.post({ leaf: 'draft', id: 'd-empty', mode: 'append', text: '   ' });
  const emptyRes = viewer.messages.find(m => m.leaf === 'draftResult' && m.id === 'd-empty');
  assert.deepEqual(emptyRes, {
    leaf: 'draftResult',
    piplus: 'draftResult',
    key: viewer.messages[0].key,
    id: 'd-empty',
    ok: false,
    status: 'rejected',
    error: 'empty_text',
  });

  viewer.post({ leaf: 'draft', id: 'd-long', mode: 'append', text: 'x'.repeat(20_001) });
  const longRes = viewer.messages.find(m => m.leaf === 'draftResult' && m.id === 'd-long');
  assert.deepEqual(longRes, {
    leaf: 'draftResult',
    piplus: 'draftResult',
    key: viewer.messages[0].key,
    id: 'd-long',
    ok: false,
    status: 'rejected',
    error: 'too_long',
  });

  const roLocation = new URL(location.href);
  roLocation.searchParams.set('issueId', 'I999');
  const roViewer = await openViewer(roLocation);
  roViewer.post({ leaf: 'draft', id: 'd-ro', mode: 'append', text: '只读页拦截' });
  const roRes = roViewer.messages.find(m => m.leaf === 'draftResult' && m.id === 'd-ro');
  assert.deepEqual(roRes, {
    leaf: 'draftResult',
    piplus: 'draftResult',
    key: roViewer.messages[0].key,
    id: 'd-ro',
    ok: false,
    status: 'rejected',
    error: 'read_only',
  });
});

it('shares only this file’s anchors with the sandbox and updates an intact Console pack without losing other files', async t => {
  const { gw, location, file } = await openDecision();
  t.after(gw.cleanup);
  const area = storageArea(), key = draftKeyForIssue('I1');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: area });
  t.after(() => Reflect.deleteProperty(globalThis, 'localStorage'));
  const first: DraftAnnotation = {
    id: 'a', sourceId: file, kind: 'text', title: 'decision.html',
    quote: 'Alpha\nBeta', beforeText: 'begin', afterText: 'end', comment: 'private note',
  };
  const second: DraftAnnotation = {
    id: 'b', sourceId: 'other.ts', title: 'other.ts', kind: 'diff', lineStart: 2, lineEnd: 5,
    quote: 'Other file', comment: 'Other comment',
  };
  const notes = [first, second];
  const encode = (state: Parameters<typeof artifactDraftTools.encodeDraft>[1]) => artifactDraftTools.encodeDraft(key, state).raw;
  area.setItem(key, encode({ text: 'Intro\n', choices: [], annotations: notes, quote: null }));
  const viewer = await openViewer(location, area);
  assert.deepEqual(viewer.messages[0].annotationItems, [{ id: 'a', quote: first.quote, beforeText: 'begin', afterText: 'end' }]);
  packDraftAnnotations(key, first.title, notes);
  writeDraft(key, readDraftState(key).text + '\nClosing');
  flushDraftPersistence(key);
  const updated = { ...first, comment: 'edited' };
  const next = packReportAnnotations({ ...readDraftState(key), annotations: [updated, second] }, [updated], artifactDraftTools)!;
  assert.equal(next.text, ['Intro\n', compileDraftAnnotations(first.title, [updated, second]), 'Closing'].join('\n'));
  assert.equal(next.text.includes('\\n'), false);
  assert.equal(next.choices.length, 1);
  assert.equal(next.choices[0].sourceId, 'artifact-annotations:a,b');
  area.setItem(key, encode(next));
  viewer.change(key);
  assert.deepEqual(viewer.messages.at(-1).items, viewer.messages[0].annotationItems);
  assert.doesNotMatch(JSON.stringify(viewer.messages), /private note|edited|Other|other\.ts|Closing/);
  // Manual edits break ownership, so an explicit re-pack must keep the changed text.
  const manual = next.text.replace('edited', 'written by hand');
  writeDraft(key, manual);
  flushDraftPersistence(key);
  const fresh = packReportAnnotations(readDraftState(key), [updated], artifactDraftTools)!;
  assert.equal(fresh.text, manual + '\n\n' + compileDraftAnnotations(first.title, [updated]));
  assert.equal(fresh.choices[0].sourceId, 'artifact-annotations:a');
  area.setItem(key, encode({ ...next, annotations: [second] }));
  viewer.change(key);
  assert.deepEqual(viewer.messages.at(-1).items, []);
  await viewer.flush();
});

it('Chromium saves structured notes, navigates highlights and edits a shared draft across standalone tabs', async t => {
  const chromium = isLocalChromiumAvailable();
  if (!chromium.available) return t.skip('[CAPABILITY_SKIP] ' + chromium.reason);
  const { browser } = await launchLocalChromium({ headless: true });
  t.after(() => closeBrowserWithTimeout(browser));
  const key = draftKeyForIssue('I1');
  for (const format of ['html', 'md']) {
    const { gw, file, location, rows } = await openDecision({ format });
    t.after(gw.cleanup);
    const narrow = format === 'md';
    fs.writeFileSync(file, narrow
      ? '# Review\n\nExcerpt\n\nContext\n\nExcerpt\n\n' + 'More\n\n'.repeat(60) + 'Last'
      : '<!doctype html><h1>Review</h1><p>Excerpt</p><p>Context</p><p>Excerpt</p>' + '<p>More</p>'.repeat(60) + '<p>Last</p>');
    const context = await browser.newContext({
      viewport: narrow ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      colorScheme: narrow ? 'dark' : 'light',
    });
    const page = await context.newPage(), peer = await context.newPage();
    for (const tab of [page, peer]) {
      tab.setDefaultTimeout(6_000);
      await tab.goto(location.href);
      await tab.locator('iframe:not([inert])').waitFor();
    }
    const state = async () => artifactDraftTools.decodeDraft(key, await page.evaluate((k: string) => localStorage.getItem(k) ?? '', key));
    const frame = page.frameLocator('iframe'), editor = page.locator('#replyEditor');
    const input = page.locator('#annotationEditor'), confirm = page.locator('#annotationConfirm');
    const target = frame.getByText('Excerpt', { exact: true }).last();
    const rail = page.locator('#annotationRail'), toggle = page.locator('#annotationToggle');
    const select = async () => {
      await target.click({ clickCount: 3 });
      await frame.locator('[data-leaf-sel-annotation]').click();
      await input.waitFor();
      assert.equal(await page.locator('#annotationExcerpt').textContent(), 'Excerpt');
    };
    assert.equal(await toggle.isVisible(), false);
    await select();
    assert.equal(await confirm.isDisabled(), true);
    assert.equal(await input.getAttribute('placeholder'), '写下对这段内容的修改意见或追问…');
    await page.locator('#annotationCancel').click();
    assert.equal(await rail.isVisible(), false);
    await select();
    assert.equal(await page.locator('footer textarea').count(), 1);
    const [body, panel, footer] = await Promise.all([page.locator('iframe'), rail, page.locator('footer')].map(el => el.boundingBox()));
    assert.ok(body.height > 0 && (narrow ? body.y + body.height <= panel.y : body.x + body.width <= panel.x));
    assert.ok(panel.y + panel.height <= footer.y);
    if (narrow) {
      const link = await page.locator('#workbenchReturn').boundingBox();
      assert.ok(link.y + link.height <= body.y);
    }
    await input.fill('First <b>note</b>');
    await input.evaluate((el: HTMLTextAreaElement) => {
      for (const key of ['Escape', 'Enter']) {
        el.dispatchEvent(new CompositionEvent('compositionstart'));
        el.dispatchEvent(new CompositionEvent('compositionend'));
        el.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true }));
      }
    });
    assert.equal(await input.inputValue(), 'First <b>note</b>');
    assert.equal(await confirm.innerText(), '保存批注');
    await confirm.click();
    assert.equal(await editor.inputValue(), '');
    assert.equal(await toggle.innerText(), '批注 (1)');
    assert.equal(await rail.locator('b').count(), 0);
    const [note] = (await state()).annotations!;
    assert.equal(note.comment, 'First <b>note</b>');
    assert.equal(note.title, path.basename(file));
    assert.ok(note.beforeText?.includes('Context'));
    await peer.locator('#annotationToggle').click();
    await peer.getByText(note.comment).waitFor();
    await page.reload();
    await page.locator('iframe:not([inert])').waitFor();
    assert.equal(await target.evaluate((el: Element) => el.contains(CSS.highlights.get('leaf-annotation')!.values().next().value!.startContainer)), true);
    await target.click({ position: { x: 12, y: 10 } });
    await rail.locator('article[aria-current="true"]:focus').waitFor();
    await frame.getByText('Last').scrollIntoViewIfNeeded();
    await rail.locator('article .comment').click();
    const documentFrame = page.mainFrame().childFrames()[0];
    await documentFrame.waitForFunction((el: Element) => el.getBoundingClientRect().bottom > 0, await target.elementHandle());
    await editor.fill('Intro\n');
    await page.locator('#annotationPack').click();
    const compiled = compileDraftAnnotations(note.title, [note]);
    assert.equal(await editor.inputValue(), 'Intro\n\n' + compiled);
    await editor.fill('Intro\n\n' + compiled + '\nClosing');
    if (narrow) await toggle.click();
    await rail.getByText('编辑', { exact: true }).click();
    await input.fill('Local work in progress');
    await peer.getByText('编辑', { exact: true }).click();
    await peer.locator('#annotationEditor').fill('Updated');
    await peer.getByText('保存', { exact: true }).click();
    await rail.getByText('Updated').waitFor();
    assert.equal(await input.inputValue(), 'Local work in progress');
    assert.equal(await confirm.innerText(), '保存批注');
    await input.press('Escape');
    assert.equal((await state()).annotations![0].id, note.id);
    await page.locator('#annotationPack').click();
    const expected = 'Intro\n\n' + compileDraftAnnotations(note.title, [{ ...note, comment: 'Updated' }]) + '\nClosing';
    assert.equal(await editor.inputValue(), expected);
    assert.equal((await state()).choices[0].sourceId, 'artifact-annotations:' + note.id);
    await peer.waitForFunction((text: string) => document.querySelector<HTMLTextAreaElement>('#replyEditor')?.value === text, expected);
    await peer.getByText('删除', { exact: true }).click();
    await toggle.waitFor({ state: 'hidden' });
    await documentFrame.waitForFunction(() => !CSS.highlights.get('leaf-annotation')?.size);
    assert.equal(await rail.isVisible(), false);
    assert.equal((await state()).annotations, undefined);
    assert.equal(await editor.inputValue(), expected);
    assert.deepEqual(rows(), []);
    await context.close();
  }
});

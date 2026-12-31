import { seedTranscriptSession } from './helpers/trace-session.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import vm from 'node:vm';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  indexIssueByIdInTx,
  indexMessageMetaInTx,
  mintRootToken,
  openKernelDb,
  writeTraceBlobAtomic,
} from '../../kernel/src/index.ts';
import { estimateTokens } from '../../platform/src/index.ts';
import {
  DEFAULT_RECENT_TRACE_ACTOR_LIMIT,
  DEFAULT_TRACE_TURN_LIMIT,
  TRACE_TEXT_REF,
  buildTraceTurnsQuery,
  listTraceTurnsPage,
  traceOverview,
  type ContextSizes,
  type TraceOverview,
  type TraceTurn,
  type TraceTurnHeader,
  type TurnContextManifest,
} from '../../store/src/index.ts';
import { GatewayAuth } from '../src/auth.ts';
import { loadGatewayConfig } from '../src/config.ts';
import { createStreamWriteController, streamTraceExport, type ExportWritableStream } from '../src/routes/traces.ts';
import { extractCookiePair, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../..');

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

interface FakeElement {
  id: string;
  tagName: string;
  dataset: Record<string, string>;
  attributes: Record<string, string>;
  style: Record<string, string>;
  disabled: boolean;
  open: boolean;
  value: string;
  href: string;
  download: string;
  onclick: (() => unknown) | null;
  onchange: (() => unknown) | null;
  ontoggle: (() => unknown) | null;
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  classList: {
    classes: Set<string>;
    add: (c: string) => void;
    remove: (c: string) => void;
    toggle: (c: string, force?: boolean) => boolean;
    contains: (c: string) => boolean;
  };
  children: FakeElement[];
  append: (child: FakeElement) => void;
  innerHTML: string;
  textContent: string;
  querySelector: (selector: string) => FakeElement | null;
  querySelectorAll: (selector: string) => FakeElement[];
  click: () => void;
}

function createClassList(initial: string[] = []) {
  const classes = new Set(initial);
  return {
    classes,
    add(c: string) { classes.add(c); },
    remove(c: string) { classes.delete(c); },
    toggle(c: string, force?: boolean) {
      if (force === undefined) {
        if (classes.has(c)) { classes.delete(c); return false; }
        classes.add(c);
        return true;
      }
      if (force) classes.add(c);
      else classes.delete(c);
      return force;
    },
    contains(c: string) { return classes.has(c); },
  };
}

function createFakeElement(
  tagName: string,
  opts: { id?: string; dataset?: Record<string, string>; attributes?: Record<string, string>; classes?: string[] } = {},
): FakeElement {
  const attributes: Record<string, string> = { ...(opts.attributes ?? {}) };
  const el: FakeElement = {
    id: opts.id ?? '',
    tagName,
    dataset: { ...(opts.dataset ?? {}) },
    attributes,
    style: {},
    disabled: false,
    open: false,
    value: '',
    href: attributes.href ?? '',
    download: '',
    onclick: null,
    onchange: null,
    ontoggle: null,
    getAttribute(name: string) {
      if (name.startsWith('data-')) return el.dataset[name.slice(5)] ?? attributes[name] ?? null;
      return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name]! : null;
    },
    setAttribute(name: string, value: string) {
      attributes[name] = String(value);
      if (name.startsWith('data-')) el.dataset[name.slice(5)] = String(value);
      if (name === 'href') el.href = String(value);
    },
    removeAttribute(name: string) {
      delete attributes[name];
      if (name.startsWith('data-')) delete el.dataset[name.slice(5)];
      if (name === 'href') el.href = '';
    },
    classList: createClassList(opts.classes),
    children: [],
    append(child) {
      el.children.push(child);
      el.textContent += child.textContent;
    },
    innerHTML: '',
    textContent: '',
    querySelector(selector: string) {
      return el.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector: string) {
      if (selector === '.turn') {
        const matches = [...el.innerHTML.matchAll(/class="turn([^"]*)"\s+data-id="([^"]+)"/g)];
        return matches.map((m) => {
          const item = createFakeElement('button', {
            dataset: { id: m[2]! },
            classes: ['turn', ...(m[1]!.includes('active') ? ['active'] : [])],
          });
          return item;
        });
      }
      if (selector === 'button[data-tab]') {
        return [...el.innerHTML.matchAll(/<button class="tab" data-tab="([^"]+)"/g)]
          .map((m) => createFakeElement('button', { dataset: { tab: m[1]! } }));
      }
      if (selector === 'button[data-req]') {
        return [...el.innerHTML.matchAll(/<button type="button" data-req="([^"]+)"/g)]
          .map((m) => createFakeElement('button', { dataset: { req: m[1]! } }));
      }
      if (selector === 'details[data-native]') {
        const count = (el.innerHTML.match(/<details\b[^>]*\bdata-native\b/g) || []).length;
        return Array.from({ length: count }, () => {
          const pre = createFakeElement('pre');
          const details = createFakeElement('details', { dataset: { native: '' } });
          details.querySelector = (childSel: string) => (childSel === 'pre' ? pre : null);
          details.querySelectorAll = (childSel: string) => (childSel === 'pre' ? [pre] : []);
          return details;
        });
      }
      return [];
    },
    click() {
      if (typeof el.onclick === 'function') el.onclick();
    },
  };
  return el;
}

function extractInlineScript(html: string): string {
  const match = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match?.[1], 'Expected inline <script> in traces HTML');
  return match[1];
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
}

function runTracesScriptInVm(
  html: string,
  opts: {
    origin?: string;
    protocol?: string;
    href?: string;
    search?: string;
    storage?: Map<string, string>;
    prefersDark?: boolean;
    fetchImpl: (url: string | URL) => Promise<unknown>;
  },
) {
  const script = extractInlineScript(html);
  const byId = new Map<string, FakeElement>();
  for (const id of ['theme', 'exportHtml', 'exportAtif', 'turns', 'turnMeta', 'detail']) {
    byId.set(id, createFakeElement(id === 'turns' || id === 'detail' ? 'div' : 'button', { id }));
  }
  byId.set('backLink', createFakeElement('a', { id: 'backLink', attributes: { href: '/' } }));
  byId.set('actorSelect', createFakeElement('select', { id: 'actorSelect' }));
  byId.set('issueSelect', createFakeElement('select', { id: 'issueSelect' }));
  const filterButtons = [
    createFakeElement('button', { dataset: { filter: 'all' }, attributes: { 'aria-pressed': 'true' }, classes: ['active'] }),
    createFakeElement('button', { dataset: { filter: 'handoff' }, attributes: { 'aria-pressed': 'false' } }),
    createFakeElement('button', { dataset: { filter: 'annotated' }, attributes: { 'aria-pressed': 'false' } }),
  ];
  const savedDownloads: Array<{ name: string; text: string; type: string }> = [];
  const turnChildrenCache: { html: string; items: FakeElement[] } = { html: '', items: [] };
  const turnsEl = byId.get('turns')!;
  const detailEl = byId.get('detail')!;
  const detailTabCache: { html: string; items: FakeElement[] } = { html: '', items: [] };
  const detailReqCache: { html: string; items: FakeElement[] } = { html: '', items: [] };
  const detailNativeCache: { html: string; items: FakeElement[] } = { html: '', items: [] };
  const detailOrigQueryAll = detailEl.querySelectorAll.bind(detailEl);
  detailEl.querySelectorAll = (selector: string) => {
    if (selector === 'button[data-tab]') {
      if (detailTabCache.html !== detailEl.innerHTML) {
        detailTabCache.html = detailEl.innerHTML;
        detailTabCache.items = detailOrigQueryAll(selector);
      }
      return detailTabCache.items;
    }
    if (selector === 'button[data-req]') {
      if (detailReqCache.html !== detailEl.innerHTML) {
        detailReqCache.html = detailEl.innerHTML;
        detailReqCache.items = detailOrigQueryAll(selector);
      }
      return detailReqCache.items;
    }
    if (selector === 'details[data-native]') {
      if (detailNativeCache.html !== detailEl.innerHTML) {
        detailNativeCache.html = detailEl.innerHTML;
        detailNativeCache.items = detailOrigQueryAll(selector);
      }
      return detailNativeCache.items;
    }
    return detailOrigQueryAll(selector);
  };
  const origQueryAll = turnsEl.querySelectorAll.bind(turnsEl);
  turnsEl.querySelectorAll = (selector: string) => {
    if (selector === '.turn') {
      if (turnChildrenCache.html !== turnsEl.innerHTML) {
        turnChildrenCache.html = turnsEl.innerHTML;
        turnChildrenCache.items = origQueryAll('.turn');
      }
      return turnChildrenCache.items;
    }
    return [];
  };

  const documentElement = createFakeElement('html');
  const body = createFakeElement('body');
  const document = {
    documentElement,
    body,
    getElementById(id: string) {
      if (id === 'loadMore' && turnsEl.innerHTML.includes('id="loadMore"')) {
        if (!byId.has('loadMore')) byId.set('loadMore', createFakeElement('button', { id: 'loadMore' }));
        return byId.get('loadMore')!;
      }
      return byId.get(id) ?? null;
    },
    querySelectorAll(selector: string) {
      if (selector === 'button[data-filter]') return filterButtons;
      return [];
    },
    createElement(tag: string) {
      const a = createFakeElement(tag);
      a.click = () => {
        const blob = blobRegistry.get(a.href);
        savedDownloads.push({ name: a.download, text: blob?.text ?? '', type: blob?.type ?? '' });
      };
      return a;
    },
  };
  const blobRegistry = new Map<string, { text: string; type: string }>();
  let blobSeq = 0;
  class FakeBlob {
    readonly text: string;
    readonly type: string;
    constructor(parts: unknown[], options?: { type?: string }) {
      this.text = parts.map((p) => String(p)).join('');
      this.type = options?.type ?? '';
    }
  }
  const FakeURL = Object.assign(URL, {
    createObjectURL(blob: FakeBlob) {
      const key = `blob:test-${++blobSeq}`;
      blobRegistry.set(key, { text: blob.text, type: blob.type });
      return key;
    },
  });

  const origin = opts.origin ?? 'http://127.0.0.1:4318';
  const search = opts.search ?? '';
  const protocol = opts.protocol ?? (opts.href ? new URL(opts.href).protocol : 'http:');
  let currentHref = opts.href ?? `${origin}/traces${search}`;
  const locationObj = {
    origin,
    protocol,
    get search() {
      try { return new URL(currentHref).search; } catch { return search; }
    },
    get href() { return currentHref; },
    set href(next: string) {
      navigations.push(next);
      currentHref = next;
    },
  };
  const navigations: string[] = [];
  const historyUpdates: string[] = [];
  const storageMap = opts.storage ?? new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
    removeItem: (k: string) => { storageMap.delete(k); },
  };
  const history = {
    pushState(_s: unknown, _t: string, url: string) {
      historyUpdates.push(url);
      currentHref = url;
    },
    replaceState(_s: unknown, _t: string, url: string) {
      historyUpdates.push(url);
      currentHref = url;
    },
  };
  const matchMedia = (query: string) => ({
    matches: query.includes('prefers-color-scheme: dark') ? Boolean(opts.prefersDark) : false,
  });

  let onStorage: ((event: { key: string }) => void) | undefined;
  const sandbox = {
    addEventListener(type: string, listener: (event: { key: string }) => void) {
      if (type === 'storage') onStorage = listener;
    },
    document,
    location: locationObj,
    history,
    localStorage,
    matchMedia,
    URL: FakeURL,
    URLSearchParams,
    Blob: FakeBlob,
    fetch: opts.fetchImpl,
    console,
    Date,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Math,
    JSON,
    Error,
    encodeURIComponent,
  };
  vm.runInNewContext(script, sandbox);
  return {
    byId,
    documentElement,
    filterButtons,
    savedDownloads,
    navigations,
    historyUpdates,
    storageMap,
    storageChanged: (key: string) => onStorage?.({ key }),
    getTurnNodes: () => turnsEl.querySelectorAll('.turn'),
    flush: async () => {
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setImmediate(r));
      }
    },
  };
}

function seedTracedTurn(
  db: ReturnType<typeof openKernelDb>,
  tracesDir: string,
  opts: {
    index: number;
    actorId: string;
    actorName: string;
    issueId?: string | null;
    secondaryIssueId?: string;
    configureRequest?: (request: TurnContextManifest['requests'][number]) => void;
    hasHandoff: boolean;
    withAnnotation: boolean;
    inheritedResume?: boolean;
    blobBytes?: number;
    createdAt: number;
  },
) {
  const msgId = `msg-trace-${String(opts.index).padStart(4, '0')}`;
  const turnId = `turn-${String(opts.index).padStart(4, '0')}`;
  const pad = opts.blobBytes ? 'x'.repeat(opts.blobBytes) : '';
  const blobs = new Map<string, string>();
  const storeText = (text: string): string => {
    const buf = Buffer.from(text, 'utf8');
    const written = writeTraceBlobAtomic(tracesDir, buf);
    blobs.set(written.sha256, text);
    return `${TRACE_TEXT_REF}${written.sha256}`;
  };

  const manifest: TurnContextManifest = {
    version: 1,
    requests: [
      {
        mode: 'api',
        kind: 'main',
        model: 'gpt-test',
        at: opts.createdAt,
        systemPrompt: storeText(`SYSTEM_PROMPT_${opts.index} ${pad}`),
        memories: {
          block: storeText(`MEMORY_BLOCK_${opts.index} ${pad}`),
          included: [{ id: 'note1', scope: 'global', topic: 'rules', chars: 20, sourceIds: [], content: `MEM_${opts.index}` }],
          excluded: [],
        },
        compactHandoff: opts.hasHandoff ? storeText(`HANDOFF_BODY_${opts.index} ${pad}`) : null,
        worldSnapshot: storeText(`<world>WORLD_SNAPSHOT_${opts.index} ${pad}</world>`),
        embeds: [
          {
            id: `embed-${opts.index}`,
            kind: opts.hasHandoff ? 'delegate' : 'note',
            original: `ORIG_${opts.index}`,
            expanded: storeText(`EXPANDED_EMBED_${opts.index} ${pad}`),
            stats: {
              references: [],
              expandedCount: 1,
              truncatedCount: 0,
              skippedBudgetCount: 0,
              deduplicatedCount: 0,
              expiredToolCount: 0,
              totalExpandedBytes: 128,
            },
          },
        ],
        historyAndTools: {
          messages: [{ role: 'user', content: storeText(`HISTORY_MSG_${opts.index} ${pad}`) }],
        },
        steps: [
          { kind: 'thinking', text: `THINK_${opts.index}` },
          { kind: 'tool', callId: `call-${opts.index}`, toolName: 'bash', input: { cmd: 'echo ok' }, output: 'ok', exitCode: 0, status: 'done' },
        ],
        response: `RESPONSE_${opts.index}`,
        sizes: {
          system: { chars: 120 + pad.length, estimatedTokens: 30 },
          memory: { chars: 80 + pad.length, estimatedTokens: 20 },
          handoff: { chars: opts.hasHandoff ? 60 + pad.length : 0, estimatedTokens: opts.hasHandoff ? 15 : 0 },
          world: { chars: 90 + pad.length, estimatedTokens: 22 },
          embed: { chars: 70 + pad.length, estimatedTokens: 17 },
          history: { chars: 100 + pad.length, estimatedTokens: 25 },
        },
      },
    ],
  };
  if (opts.inheritedResume) {
    const request = manifest.requests[0]!;
    request.kind = 'resume';
    request.systemPrompt = null;
    request.memories.block = null;
    request.inheritedSystemPrompt = storeText(`SYSTEM_PROMPT_${opts.index} ${pad}`);
    request.inheritedMemories = { ...request.memories, block: storeText(`MEMORY_BLOCK_${opts.index} ${pad}`) };
    request.inheritedSizes = {
      system: { chars: 68, estimatedTokens: 17 },
      memory: { chars: 32, estimatedTokens: 8 },
    };
    request.sizes.system = { chars: 0, estimatedTokens: 0 };
    request.sizes.memory = { chars: 0, estimatedTokens: 0 };
    request.inheritedFrom = { messageId: 'msg-trace-0001', turnId: 'turn-0001', createdAt: opts.createdAt - 2000 };
  }
  opts.configureRequest?.(manifest.requests[0]!);
  const packedManifest = Buffer.from(JSON.stringify(manifest), 'utf8');
  const manifestBlob = writeTraceBlobAtomic(tracesDir, packedManifest);
  blobs.set(manifestBlob.sha256, packedManifest.toString('utf8'));

  const summary = {
    mode: 'api',
    model: 'gpt-test',
    requestCount: 1,
    hasHandoff: opts.hasHandoff,
    issueIds: opts.issueId
      ? (opts.secondaryIssueId ? [opts.issueId, opts.secondaryIssueId] : [opts.issueId])
      : [],
    actorName: opts.actorName,
    parentId: null,
  };
  const meta = JSON.stringify({
    contextManifestCasSha256: manifestBlob.sha256,
    contextSummary: summary,
    contextSizes: manifest.requests[0]!.sizes,
  });

  db.raw.prepare(
    `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
     VALUES (?, ?, ?, 'assistant', 'assistant', ?, ?, ?)`,
  ).run(msgId, opts.actorId, turnId, `turn ${opts.index}`, opts.createdAt, meta);

  const linkStmt = db.raw.prepare(`INSERT OR IGNORE INTO trace_context_refs (message_id, sha256) VALUES (?, ?)`);
  for (const sha of blobs.keys()) {
    linkStmt.run(msgId, sha);
  }

  if (opts.withAnnotation) {
    db.raw.prepare(
      `INSERT INTO trace_annotations (id, actor_id, message_id, issue_id, section, severity, tag, summary, evidence_refs, created_by, created_at)
       VALUES (?, ?, ?, ?, 'memory', 'warn', 'scope-check', ?, ?, 'trace-xray', ?)`,
    ).run(
      `ann-${opts.index}`,
      opts.actorId,
      msgId,
      opts.issueId ?? null,
      `Annotation finding #${opts.index}`,
      JSON.stringify([`message:${msgId}#request:1:memory`]),
      opts.createdAt + 1,
    );
  }
  return { msgId, turnId, manifestSha: manifestBlob.sha256 };
}

describe('Trace access and export privacy', () => {
  it('resolves inbox-backed owner reports to their producing trace turn', async (t) => {
    const stack = await startGatewayStack({
      prefix: 'leaf-traces-inbox-resolution-',
      seed(db, paths) {
        db.raw.exec(`INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
          VALUES ('root', 'root', 'Coordinator', NULL, 'idle', 1);`);
        seedTracedTurn(db, paths.tracesDir, {
          index: 91, actorId: 'root', actorName: 'Coordinator', issueId: 'I91', hasHandoff: false, withAnnotation: false, createdAt: 91,
        });
        const insert = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
          VALUES ('user', 'root', ?, ?, ?, ?)`);
        insert.run('message', JSON.stringify({ text: 'main report', turnId: 'turn-0091' }), 91, 91);
        insert.run('issue_say', JSON.stringify({ text: 'issue report', turnId: 'turn-0091', issueId: 'I91' }), 92, 92);
      },
    });
    t.after(stack.cleanup);
    for (const id of ['inbox:1', 'inbox:root:2']) {
      const detail = await fetch(`${stack.baseUrl}/api/traces/turns/${encodeURIComponent(id)}`);
      assert.equal(detail.status, 200, id);
      assert.equal((await detail.json()).messageId, 'msg-trace-0091');
      const overview = await fetch(`${stack.baseUrl}/api/traces/overview?messageId=${encodeURIComponent(id)}&issue=I91`);
      assert.equal(overview.status, 200, `overview ${id}`);
      assert.equal((await overview.json()).turns[0]?.messageId, 'msg-trace-0091');
      assert.equal((await fetch(`${stack.baseUrl}/traces?messageId=${encodeURIComponent(id)}`)).status, 200);
    }
  });

  it('selects the clicked delivery across attachments and renders its body only inside the matching issue', async t => {
    const issueA = ['I', '1'].join('');
    const issueB = ['I', '2'].join('');
    const stack = await startGatewayStack({
      prefix: 'leaf-traces-delivery-',
      seed(db, paths) {
        db.raw.exec(`INSERT INTO actors (id,kind,name,status,updated_at) VALUES ('root','root','Coordinator','idle',1)`);
        for (const index of [1, 2]) {
          seedTracedTurn(db, paths.tracesDir, {
            index, actorId: 'root', actorName: 'Coordinator', issueId: issueA,
            hasHandoff: false, withAnnotation: false, createdAt: index * 100,
          });
        }
        db.raw.exec(`UPDATE messages_meta SET turn_id='same-turn' WHERE actor_id='root'`);
        const insert = db.raw.prepare(`INSERT INTO inbox (target_actor_id,sender_id,kind,ref_id,payload,deliver_at,created_at)
          VALUES ('user','root',?,?,?,?,?)`);
        insert.run('issue_say', issueA, JSON.stringify({ body: 'delivered first\nsecond line', turnId: 'same-turn' }), 90, 90);
        insert.run('message', issueB, JSON.stringify({ text: 'sibling body', turnId: 'same-turn' }), 95, 95);
        insert.run('message', issueA, JSON.stringify({ text: 'delivered later', turnId: 'same-turn' }), 180, 180);
      },
    });
    t.after(stack.cleanup);
    const detail = await (await fetch(stack.baseUrl + `/api/traces/turns/inbox:1?actor=root&issue=${issueA}`)).json() as TraceTurn;
    assert.equal(detail.messageId, 'msg-trace-0001');
    assert.deepEqual(detail.deliveries?.map(row => row.text), ['delivered first\nsecond line']);
    const last = await (await fetch(stack.baseUrl + '/api/traces/turns/inbox:3')).json() as TraceTurn;
    assert.equal(last.messageId, 'msg-trace-0002');
    assert.deepEqual(last.deliveries?.map(row => row.text), ['delivered later']);
    const html = await (await fetch(stack.baseUrl + `/api/traces/export?format=html&issue=${issueA}&profile=published`)).text();
    assert.doesNotMatch(html, /sibling body/);
    const offline = runTracesScriptInVm(html, {
      protocol: 'file:', search: '?messageId=msg-trace-0001',
      fetchImpl: async () => { throw new Error('offline exports must not fetch'); },
    });
    await offline.flush();
    assert.match(offline.byId.get('detail')!.innerHTML, /data-flow-output[\s\S]*ctx issue say[\s\S]*delivered first\nsecond line/);
    assert.match(offline.byId.get('detail')!.innerHTML, /发到工单[\s\S]*模型末尾返回 · 仅回合摘要/);
  });

  it('keeps multi-request API loops readable, folds large tool output, and explains reclaimed details', async t => {
    const stack = await startGatewayStack({
      prefix: 'leaf-traces-complex-flow-',
      seed(db, paths) {
        db.raw.exec(`INSERT INTO actors (id,kind,name,status,updated_at) VALUES ('root','root','Coordinator','idle',1)`);
        const sizes: ContextSizes = {
          system: { chars: 80, estimatedTokens: 20 }, memory: { chars: 0, estimatedTokens: 0 },
          handoff: { chars: 0, estimatedTokens: 0 }, world: { chars: 0, estimatedTokens: 0 },
          embed: { chars: 0, estimatedTokens: 0 }, history: { chars: 40, estimatedTokens: 10 },
        };
        const requests: TurnContextManifest['requests'] = Array.from({ length: 6 }, (_, index) => ({
          mode: 'api', kind: index === 0 ? 'main' : 'tool', model: 'loop-model', at: 100 + index,
          systemPrompt: 'LOOP_SYSTEM', memories: { block: null, included: [], excluded: [] },
          compactHandoff: null, worldSnapshot: null, embeds: [],
          historyAndTools: { messages: [{ role: 'user', content: `loop-input-${index}` }] },
          steps: [{
            kind: 'tool', callId: `loop-call-${index}`, toolName: 'bash', input: { cmd: `echo step-${index}` },
            output: index === 5 ? `large output\n${'L'.repeat(2200)}` : `loop-output-${index}`,
            status: 'done',
          }],
          response: `LOOP_RESPONSE_${index}`, sizes,
        }));
        const manifest: TurnContextManifest = { version: 1, requests };
        const manifestBlob = writeTraceBlobAtomic(paths.tracesDir, Buffer.from(JSON.stringify(manifest), 'utf8'));
        db.raw.prepare(`INSERT INTO messages_meta (id,actor_id,turn_id,role,kind,summary,created_at,meta)
          VALUES ('msg-loop','root','turn-loop','assistant','assistant','loop',?,?)`).run(
          100, JSON.stringify({ contextManifestCasSha256: manifestBlob.sha256,
            contextSummary: { mode: 'api', model: 'loop-model', requestCount: 6, hasHandoff: false, issueIds: [], actorName: 'Coordinator', parentId: null },
            contextSizes: sizes }),
        );
        db.raw.prepare(`INSERT INTO trace_context_refs (message_id,sha256) VALUES ('msg-loop',?)`).run(manifestBlob.sha256);
        const reclaimed = seedTracedTurn(db, paths.tracesDir, {
          index: 99, actorId: 'root', actorName: 'Coordinator', issueId: null,
          hasHandoff: false, withAnnotation: false, createdAt: 200,
        });
        db.raw.prepare(`UPDATE messages_meta SET meta=json_set(meta,'$.detailsReclaimed',1) WHERE id=?`).run(reclaimed.msgId);
      },
    });
    t.after(stack.cleanup);

    const loopDetail = await (await fetch(`${stack.baseUrl}/api/traces/turns/msg-loop`)).json() as TraceTurn;
    assert.equal(loopDetail.manifest.requests.length, 6);
    assert.match(String(loopDetail.manifest.requests[5]!.steps[0]?.output), /^large output/);
    const reclaimedDetail = await (await fetch(`${stack.baseUrl}/api/traces/turns/msg-trace-0099`)).json() as TraceTurn;
    assert.equal(reclaimedDetail.detailsReclaimed, true);
    assert.equal(reclaimedDetail.manifest.requests.length, 0);

    const html = await (await fetch(`${stack.baseUrl}/api/traces/export?format=html`)).text();
    const offlineLoop = runTracesScriptInVm(html, {
      protocol: 'file:', search: '?messageId=msg-loop',
      fetchImpl: async () => { throw new Error('offline exports must not fetch'); },
    });
    await offlineLoop.flush();
    const loopHtml = offlineLoop.byId.get('detail')!.innerHTML;
    assert.equal(loopHtml.match(/LOOP_SYSTEM/g)?.length, 1, 'unchanged API system prompt should appear once in the flow');
    assert.equal(loopHtml.match(/data-flow-output/g)?.length, 1);
    assert.match(loopHtml, /本轮 6 次请求共新增 720 字符 · 180 tokens（含前文共 6 轮未压缩上下文）/);
    assert.ok(loopHtml.includes('LOOP_RESPONSE_0') && loopHtml.includes('LOOP_RESPONSE_5'));
    assert.match(loopHtml, /展开全部 2213 字符/);

    const offlineReclaimed = runTracesScriptInVm(html, {
      protocol: 'file:', search: '?messageId=msg-trace-0099',
      fetchImpl: async () => { throw new Error('offline exports must not fetch'); },
    });
    await offlineReclaimed.flush();
    const reclaimedHtml = offlineReclaimed.byId.get('detail')!.innerHTML;
    assert.match(reclaimedHtml, /本轮详情已回收[\s\S]*原始请求与执行步骤已不可读/);
    assert.equal(reclaimedHtml.includes('data-flow-output'), false);
  });

  it('keeps lowercase s characters intact in live and offline trigger summaries', async (t) => {
    const stack = await startGatewayStack({ prefix: 'leaf-traces-regex-' });
    t.after(stack.cleanup);
    const live = await (await fetch(`${stack.baseUrl}/traces`)).text();
    const offline = await (await fetch(`${stack.baseUrl}/api/traces/export?format=html&profile=published`)).text();
    const trigger = '请检查 src/assets/status.ts，运行 npm test，说明 tests passed 是否成立。';
    for (const html of [live, offline]) {
      const script = extractInlineScript(html);
      const start = script.indexOf('function cleanTriggerText');
      const end = script.indexOf('function triggerText', start);
      assert.ok(start >= 0 && end > start, 'generated page must include cleanTriggerText');
      const cleanTriggerText = new Function(`return (${script.slice(start, end).trim()})`)() as (value: string) => string;
      assert.equal(cleanTriggerText(trigger), trigger);
      assert.equal(cleanTriggerText('issue status: tests passed'), 'issue status: tests passed');
    }
  });

  it('requires an owner session for the viewer and every trace API', async (t) => {
    const authPassphrase = crypto.randomUUID();
    const editorToken = crypto.randomUUID();
    const stack = await startGatewayStack({
      prefix: 'leaf-trace-auth-',
      gatewayOptions: { requireAuth: true, authPassphrase, editorToken },
    });
    t.after(stack.cleanup);
    const { baseUrl } = stack;
    const login = await postJson(`${baseUrl}/api/session`, { token: editorToken });
    assert.equal(login.status, 200);
    const headers = { Cookie: extractCookiePair(login.headers) };
    for (const [method, route] of [
      ['GET', '/traces'],
      ['GET', '/api/traces/overview'],
      ['GET', '/api/traces/actors/root'],
      ['GET', '/api/traces/actors/root?full=1'],
      ['GET', '/api/traces/turns/example'],
      ['GET', '/api/traces/annotations'],
      ['POST', '/api/traces/annotations'],
      ['DELETE', '/api/traces/annotations/example'],
      ['GET', '/api/traces/export?format=json'],
      ['GET', '/api/traces/export?format=html&profile=published'],
      ['GET', '/api/traces/export?format=atif'],
    ] as const) {
      const res = await fetch(baseUrl + route, { method, headers });
      assert.equal(res.status, 403, `${method} ${route}`);
      assert.equal((await res.json()).code, 'FORBIDDEN');
    }
    const url = baseUrl + '/api/traces/overview';
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${authPassphrase}` } })).status, 200);
  });

  it('builds offline directories only from exported turns, even for a shared turn or an empty page', async (t) => {
    const stack = await startGatewayStack({
      prefix: 'leaf-trace-scope-',
      seed(db, paths) {
        db.raw.exec(`
          INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
            VALUES ('root', 'root', 'Coordinator', NULL, 'idle', 1),
                   ('other', 'worker', 'UnrelatedWorker', 'root', 'idle', 2);
          INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
            VALUES ('I1', 1, 'Selected topic', '', 'doing', 2, 1, 1, '{}'),
                   ('I2', 2, 'Confidential topic', '', 'todo', 2, 2, 2, '{}'),
                   ('I3', 3, 'Other topic', '', 'done', 2, 3, 3, '{}');
        `);
        seedTracedTurn(db, paths.tracesDir, {
          index: 1, actorId: 'root', actorName: 'Coordinator', issueId: 'I1', secondaryIssueId: 'I2',
          hasHandoff: false, withAnnotation: true, createdAt: 10,
        });
        seedTracedTurn(db, paths.tracesDir, {
          index: 2, actorId: 'other', actorName: 'UnrelatedWorker', issueId: 'I3',
          hasHandoff: false, withAnnotation: false, createdAt: 20,
        });
      },
    });
    t.after(stack.cleanup);
    const getExport = async (query: string) => {
      const res = await fetch(`${stack.baseUrl}/api/traces/export?format=html&${query}`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(!html.includes('UnrelatedWorker') && !html.includes('Other topic'), query);
      const data = /const INITIAL=(\{[\s\S]*?\});let overview/.exec(html);
      assert.ok(data?.[1]);
      return JSON.parse(data[1]) as { overview: TraceOverview; turns: TraceTurn[] };
    };
    for (const query of ['issueId=I1&profile=published', 'issue=I1', 'issueId=I1&actorId=root']) {
      const data = await getExport(query);
      assert.equal(JSON.stringify(data).includes('Confidential topic'), false);
      assert.deepEqual(data.overview.issues.map(issue => issue.title), ['Selected topic']);
      assert.deepEqual(data.overview.actors.map(actor => actor.name), ['Coordinator']);
      assert.deepEqual(data.turns.map(turn => turn.issueIds), [['I1']]);
      assert.equal(data.overview.annotationCount, 1);
    }
    const secondary = await getExport('issueId=I2&profile=published');
    assert.equal(secondary.overview.annotationCount, 0);
    assert.equal(secondary.turns[0]!.annotationCount, 0);
    assert.deepEqual(secondary.turns[0]!.annotations, []);
    const byActor = await getExport('actorId=root&profile=published');
    assert.deepEqual(byActor.overview.actors.map(actor => actor.id), ['root']);
    assert.deepEqual(byActor.overview.issues.map(issue => issue.id).sort(), ['I1', 'I2']);
    const empty = await getExport('actorId=missing&profile=published');
    assert.deepEqual(empty.overview.issues, []);
    assert.deepEqual(empty.overview.actors, []);
    assert.deepEqual(empty.turns, []);
  });

  it('scrubs private context and network identifiers in every published format while retaining measurements', async (t) => {
    const contact = 'contact+team@example.invalid local@intranet git@forge.invalid:private-repo/app.git ssh://dev@build.invalid:22/repo';
    const ips = ['10.20.30.40:8080', '172.16.1.2', '172.31.1.2', '192.168.1.2', '100.64.1.2', '100.127.1.2:443'];
    const pins = '<user-profile>private-profile</user-profile>\n<memory>\nprivate-note\n</memory>';
    const inheritedBlock = 'private-inherited-block';
    const world = '<world>\n  <active_issues><doing>private-backlog</doing></active_issues>\n</world>';
    const stack = await startGatewayStack({
      prefix: 'leaf-trace-scrub-',
      seed(db, paths) {
        db.raw.exec("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root','root','Coordinator','idle',1)");
        seedTracedTurn(db, paths.tracesDir, {
          index: 1, actorId: 'root', actorName: 'Coordinator', issueId: 'I1',
          hasHandoff: false, withAnnotation: false, createdAt: 10,
          configureRequest(req) {
            req.systemPrompt = 'Guide to `<memory>` pins. public-instructions ' + pins + ' public-tail';
            req.memories = {
              block: pins,
              included: [{ id: 'note1', scope: 'global', chars: 12, sourceIds: [], topic: 'private-topic',
                content: 'private-content', original: 'private-original' }],
              excluded: [{ id: 'note2', scope: 'global', topic: 'private-excluded', reason: 'scope_mismatch' }],
            };
            req.worldSnapshot = world;
            req.inheritedMemories = { ...req.memories, block: inheritedBlock };
            req.inheritedSystemPrompt = 'previous prompt ' + inheritedBlock;
            req.historyAndTools.messages.push({ role: 'user', content: req.systemPrompt + world });
            req.historyAndTools.payload = {
              prompt: '<world-delta workers="upsert"><worker name="private-worker" /></world-delta>',
              quote: '&lt;memory&gt;private-quoted&lt;/memory&gt;',
            };
            req.steps = [
              { kind: 'thinking', text: 'public-step ' + pins },
              { kind: 'tool', input: { origin: contact, addresses: ips, 'private-key@example.invalid': 'value' } },
            ];
            req.response = 'public-response <memory>private-truncated';
          },
        });
      },
    });
    t.after(stack.cleanup);
    const url = stack.baseUrl + '/api/traces/export?issueId=I1';
    const markers = [
      'private-', 'contact+team', 'example.invalid', 'local@intranet', 'forge.invalid', 'build.invalid',
      ...ips.map(ip => ip.split(':')[0]!),
    ];
    for (const format of ['html', 'atif', 'json']) {
      const res = await fetch(`${url}&format=${format}&profile=published`);
      assert.equal(res.status, 200);
      const text = await res.text();
      for (const marker of markers) assert.ok(!text.includes(marker), `${format} exposed ${marker}`);
      assert.match(text, /public-step/);
      assert.match(text, /public-response/);
      if (format !== 'json') continue;
      const [turn] = JSON.parse(text).turns as TraceTurn[];
      const req = turn!.manifest.requests[0]!;
      assert.match(req.systemPrompt!, /public-instructions.*public-tail/s);
      assert.deepEqual(req.sizes.memory, { chars: 80, estimatedTokens: 20 });
      assert.equal(req.memories.included[0]!.chars, 12);
      assert.equal(req.memories.excluded[0]!.reason, 'scope_mismatch');
    }
    const raw = await (await fetch(url)).text();
    for (const marker of markers) assert.ok(raw.includes(marker), `missing raw fixture ${marker}`);
    assert.ok(raw.includes('private-original'));
  });

  it('redacts memory deltas, native image bytes, and sibling issue bodies from published trace exports', async (t) => {
    const imageBytes = Buffer.from([255, 255, 255, 0, 1, 2]).toString('base64');
    const stack = await startGatewayStack({
      prefix: 'leaf-trace-sibling-redaction-',
      seed(db, paths) {
        db.raw.exec("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root','root','Coordinator','idle',1)");
        seedTracedTurn(db, paths.tracesDir, {
          index: 1, actorId: 'root', actorName: 'Coordinator', issueId: 'I1', secondaryIssueId: 'I2',
          hasHandoff: false, withAnnotation: false, createdAt: 10,
          configureRequest(req) {
            const delta = '<memory-delta>\nprivate-memory-delta\n</memory-delta>';
            req.systemPrompt = `public rules ${delta}`;
            req.historyAndTools.messages = [
              { role: 'user', content: '<ch:owner issue="I1">target input</ch:owner>' },
              { role: 'user', content: '<ch:owner issue="I2">sibling input</ch:owner>' },
              { role: 'tool', toolName: 'read', toolCallId: 'cross-call', content: 'sibling tool result' },
            ];
            req.historyAndTools.payload = {
              messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageBytes } }] }],
              options: {
                wireRequest: JSON.stringify({
                  messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${imageBytes}` } }] }],
                }),
              },
            };
            req.embeds = [{
              id: 'cross-embed', kind: 'note', original: 'sibling original',
              expanded: 'sibling expanded body',
              received: '<ch:worker issue="I2">sibling embed body</ch:worker>',
              stats: { references: [], expandedCount: 1, truncatedCount: 0, skippedBudgetCount: 0, deduplicatedCount: 0, expiredToolCount: 0, totalExpandedBytes: 20 },
            }];
            req.steps = [{ kind: 'tool', callId: 'cross-call', toolName: 'read', input: { issueId: 'I2' }, output: 'sibling tool result', status: 'done' }];
          },
        });
      },
    });
    t.after(stack.cleanup);

    const response = await fetch(`${stack.baseUrl}/api/traces/export?format=json&profile=published&issueId=I1`);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.doesNotMatch(body, /private-memory-delta|sibling input|sibling tool result|sibling embed body|sibling expanded body/);
    assert.match(body, /\[cross-issue-redacted\]/);
    assert.doesNotMatch(body, new RegExp(imageBytes));
    assert.match(body, /image\/png/);
    assert.match(body, /\[image-bytes-redacted\]/);
  });
});

describe('Traces bounded pagination, streaming export, offline viewer, and proxy contract', () => {
  it('handles 300 traced turns (6x32KB blobs each) with bounded pagination, batched overview, lightweight actor endpoint, and bounded streaming export', async () => {
    const baseTs = 1_760_000_000_000;
    const stack = await startGatewayStack({
      prefix: 'leaf-traces-scale-',
      seed(db, paths) {
        db.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`,
        ).run(baseTs);

        // Seed 45 distinct issues (> 30 recent window) to exercise batched issue lookup in traceOverview
        const insIssue = db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, '', 'done', 2, 'agent1', ?, ?, '{}')`,
        );
        for (let i = 1; i <= 45; i++) {
          insIssue.run(`I${i}`, i, `Issue Title ${i}`, baseTs + i, baseTs + i);
        }

        // Seed 300 traced turns with 6x32KB CAS blobs each (shared blob payloads for fast deterministic setup)
        const sharedPad = 'A'.repeat(32_768);
        const blobShas: string[] = [];
        for (let b = 0; b < 6; b++) {
          const buf = Buffer.from(`BLOB_${b}_${crypto.createHash('md5').update(String(b)).digest('hex')}_${sharedPad}`, 'utf8');
          blobShas.push(writeTraceBlobAtomic(paths.tracesDir, buf).sha256);
        }

        db.inTransaction(() => {
          const insMsg = db.raw.prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
             VALUES (?, 'agent1', ?, 'assistant', 'assistant', ?, ?, ?)`,
          );
          const insRef = db.raw.prepare(
            `INSERT OR IGNORE INTO trace_context_refs (message_id, sha256) VALUES (?, ?)`,
          );
          const insAnn = db.raw.prepare(
            `INSERT INTO trace_annotations (id, actor_id, message_id, issue_id, section, severity, tag, summary, evidence_refs, created_by, created_at)
             VALUES (?, 'agent1', ?, ?, 'history', 'info', 'scale-tag', 'Scale note', '["ref:1"]', 'trace-xray', ?)`,
          );

          for (let i = 1; i <= 300; i++) {
            const issueId = `I${((i - 1) % 45) + 1}`;
            const hasHandoff = i % 5 === 0;
            const withAnn = i % 10 === 0;
            const manifest: TurnContextManifest = {
              version: 1,
              requests: [{
                mode: 'api',
                kind: 'main',
                model: 'gpt-scale',
                at: baseTs + i * 1000,
                systemPrompt: `${TRACE_TEXT_REF}${blobShas[0]}`,
                memories: { block: `${TRACE_TEXT_REF}${blobShas[1]}`, included: [], excluded: [] },
                compactHandoff: hasHandoff ? `${TRACE_TEXT_REF}${blobShas[2]}` : null,
                worldSnapshot: `${TRACE_TEXT_REF}${blobShas[3]}`,
                embeds: [{
                  id: `emb-${i}`,
                  kind: 'note',
                  original: 'o',
                  expanded: `${TRACE_TEXT_REF}${blobShas[4]}`,
                  stats: { references: [], expandedCount: 1, truncatedCount: 0, skippedBudgetCount: 0, deduplicatedCount: 0, expiredToolCount: 0, totalExpandedBytes: 32768 },
                }],
                historyAndTools: { messages: [{ role: 'user', content: `${TRACE_TEXT_REF}${blobShas[5]}` }] },
                steps: [],
                response: `ok-${i}`,
                sizes: {
                  system: { chars: 32768, estimatedTokens: 8192 },
                  memory: { chars: 32768, estimatedTokens: 8192 },
                  handoff: { chars: hasHandoff ? 32768 : 0, estimatedTokens: hasHandoff ? 8192 : 0 },
                  world: { chars: 32768, estimatedTokens: 8192 },
                  embed: { chars: 32768, estimatedTokens: 8192 },
                  history: { chars: 32768, estimatedTokens: 8192 },
                },
              }],
            };
            const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
            const manifestSha = writeTraceBlobAtomic(paths.tracesDir, manifestBuf).sha256;
            const msgId = `scale-msg-${String(i).padStart(4, '0')}`;
            const meta = JSON.stringify({
              contextManifestCasSha256: manifestSha,
              contextSummary: {
                mode: 'api',
                model: 'gpt-scale',
                requestCount: 1,
                hasHandoff,
                issueIds: [issueId],
                actorName: 'Master',
                parentId: null,
              },
              contextSizes: manifest.requests[0]!.sizes,
            });
            insMsg.run(msgId, `scale-turn-${i}`, `scale ${i}`, baseTs + i * 1000, meta);
            insRef.run(msgId, manifestSha);
            for (const sha of blobShas) insRef.run(msgId, sha);
            if (withAnn) insAnn.run(`scale-ann-${i}`, msgId, issueId, baseTs + i * 1000 + 1);
          }
        });
      },
    });

    try {
      // 1. Store pagination walks all 300 turns cleanly in bounded pages
      const seenIds = new Set<string>();
      let cursor: string | undefined;
      let pages = 0;
      while (true) {
        const page = listTraceTurnsPage(stack.db.raw, { cursor });
        pages += 1;
        assert.ok(page.turns.length <= DEFAULT_TRACE_TURN_LIMIT);
        for (const t of page.turns) {
          assert.equal(seenIds.has(t.messageId), false, `duplicate turn ${t.messageId} across pages`);
          seenIds.add(t.messageId);
        }
        if (!page.hasMore) {
          assert.equal(page.nextCursor, null);
          break;
        }
        assert.ok(page.nextCursor);
        cursor = page.nextCursor;
      }
      assert.equal(seenIds.size, 300);
      assert.equal(pages, 3);

      // 2. traceOverview batches all 45 issue metadata lookups cleanly
      const allPage = listTraceTurnsPage(stack.db.raw, { limit: 300 });
      const overview = traceOverview(stack.db.raw, allPage.turns, true);
      assert.equal(overview.issues.length, 45);
      for (let i = 1; i <= 45; i++) {
        const found = overview.issues.find((it) => it.id === `I${i}`);
        assert.ok(found, `missing issue I${i}`);
        assert.equal(found.title, `Issue Title ${i}`);
      }

      // 3. GET /api/traces/actors/agent1 defaults to lightweight headers (bounded, small payload)
      const actorRes = await fetch(`${stack.baseUrl}/api/traces/actors/agent1`);
      assert.equal(actorRes.status, 200);
      const actorText = await actorRes.text();
      assert.ok(actorText.length < 512 * 1024, `expected lightweight actor payload <512KB, got ${actorText.length} bytes`);
      const actorBody = JSON.parse(actorText) as { turns: Array<Record<string, unknown>>; hasMore: boolean; nextCursor: string | null };
      assert.equal(actorBody.turns.length, 100);
      assert.equal(actorBody.hasMore, true);
      assert.ok(actorBody.nextCursor);
      assert.equal(actorBody.turns[0]!.manifest, undefined, 'default actor endpoint must not hydrate full manifests');

      // Explicit ?full=1&limit=6 returns bounded hydrated turns
      const actorFullRes = await fetch(`${stack.baseUrl}/api/traces/actors/agent1?full=1&limit=6`);
      assert.equal(actorFullRes.status, 200);
      const actorFull = (await actorFullRes.json()) as { turns: Array<{ manifest?: TurnContextManifest }> };
      assert.equal(actorFull.turns.length, 6);
      assert.ok(actorFull.turns.every((t) => t.manifest?.version === 1));

      // 4. GET /api/traces/export?format=html&profile=published is bounded and streams cleanly
      const rssBefore = process.memoryUsage().rss;
      const exportRes = await fetch(`${stack.baseUrl}/api/traces/export?format=html&profile=published`);
      assert.equal(exportRes.status, 200);
      assert.match(exportRes.headers.get('content-security-policy') ?? '', /default-src 'none'/);
      const exportedHtml = await exportRes.text();
      const rssDeltaMb = (process.memoryUsage().rss - rssBefore) / (1024 * 1024);
      assert.ok(rssDeltaMb < 200, `expected bounded export RSS delta <200MB, got +${rssDeltaMb.toFixed(1)}MB`);
      const initialMatch = /const INITIAL=(\{[\s\S]*?\});let overview/.exec(exportedHtml);
      assert.ok(initialMatch?.[1], 'expected INITIAL JSON payload in exported HTML');
      const initialObj = JSON.parse(initialMatch[1]) as { truncated: boolean; nextCursor: string | null; turns: Array<{ manifest: TurnContextManifest }> };
      assert.equal(initialObj.turns.length, 50);
      assert.equal(initialObj.truncated, true);
      assert.ok(initialObj.nextCursor);
      assert.ok(initialObj.turns.every((t) => t.manifest?.version === 1));

      // 5. Filtered export isolates strictly to requested issue
      const issueExportRes = await fetch(`${stack.baseUrl}/api/traces/export?format=json&issueId=I7&profile=published`);
      assert.equal(issueExportRes.status, 200);
      const issueExport = (await issueExportRes.json()) as { turns: Array<{ issueIds: string[] }> };
      assert.ok(issueExport.turns.length > 0);
      assert.ok(issueExport.turns.every((t) => t.issueIds.includes('I7')));
    } finally {
      await stack.cleanup();
    }
  });

  it('renders all 6 Context sections offline with 0 fetch calls, working toolbar filters, live URL param forwarding, auto-select turn, compliant dark contrast, and Vite /traces proxy', async () => {
    const baseTs = 1_761_000_000_000;
    let seeded: Array<{ msgId: string; turnId: string }> = [];
    const stack = await startGatewayStack({
      prefix: 'leaf-traces-offline-',
      seed(db, paths) {
        db.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`,
        ).run(baseTs);
        db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
           VALUES ('I1', 1, 'Issue One', '', 'doing', 2, 'agent1', ?, ?, '{}'),
                  ('I2', 2, 'Issue Two', '', 'doing', 2, 'agent1', ?, ?, '{}')`,
        ).run(baseTs, baseTs, baseTs + 1, baseTs + 1);

        seeded = [
          seedTracedTurn(db, paths.tracesDir, {
            index: 1, actorId: 'agent1', actorName: 'Master', issueId: 'I1',
            hasHandoff: false, withAnnotation: false, createdAt: baseTs + 1000,
          }),
          seedTracedTurn(db, paths.tracesDir, {
            index: 2, actorId: 'agent1', actorName: 'Master', issueId: 'I1',
            hasHandoff: true, withAnnotation: false, createdAt: baseTs + 2000,
          }),
          seedTracedTurn(db, paths.tracesDir, {
            index: 3, actorId: 'agent1', actorName: 'Master', issueId: 'I2',
            hasHandoff: true, withAnnotation: true, inheritedResume: true, createdAt: baseTs + 3000,
          }),
        ];
      },
    });

    try {
      // 1. Export static HTML and verify true offline execution with poisoned fetch()
      const exportRes = await fetch(`${stack.baseUrl}/api/traces/export?format=html&profile=published`);
      assert.equal(exportRes.status, 200);
      const html = await exportRes.text();

      // CSS hygiene: no thick border-left (>=2px), and >=4.5:1 contrast for light & dark .annotation
      assert.doesNotMatch(html, /border-left\s*:\s*[2-9]\d*px/i, 'must not use thick single-side border-left');
      assert.ok(contrastRatio('#242827', '#f5e2d8') >= 4.5, 'light annotation body contrast must be >=4.5:1');
      assert.ok(contrastRatio('#55453d', '#f5e2d8') >= 4.5, 'light annotation muted contrast must be >=4.5:1');
      assert.ok(contrastRatio('#e6ece8', '#32221d') >= 4.5, 'dark annotation body contrast must be >=4.5:1');
      assert.ok(contrastRatio('#c8b4ab', '#32221d') >= 4.5, 'dark annotation muted contrast must be >=4.5:1');

      let offlineFetchCalls = 0;
      const offlineVm = runTracesScriptInVm(html, {
        fetchImpl: async () => {
          offlineFetchCalls += 1;
          throw new Error('Offline static HTML must never call fetch()');
        },
      });
      await offlineVm.flush();
      assert.equal(offlineFetchCalls, 0);
      assert.equal(offlineVm.byId.get('exportHtml')!.style.display, 'none');
      assert.equal(offlineVm.getTurnNodes().length, 3);

      // Click the annotated + handoff turn (index 0 in DESC order is seeded[2])
      offlineVm.getTurnNodes()[0]!.click();
      await offlineVm.flush();
      assert.equal(offlineFetchCalls, 0, 'clicking a turn in offline static HTML must NOT call fetch()');
      const detailHtml = offlineVm.byId.get('detail')!.innerHTML;
      assert.match(detailHtml, /含压缩交接/);
      assert.ok(detailHtml.includes('SYSTEM_PROMPT_3'), 'systemPrompt must render');
      assert.ok(!html.includes('MEMORY_BLOCK_') && !html.includes('MEM_3'), 'published memories must be folded, including inherited pins');
      assert.ok(detailHtml.includes('[memory]'), 'published memory placeholder must render');
      assert.ok(detailHtml.includes('HANDOFF_BODY_3'), 'compactHandoff must render');
      assert.ok(detailHtml.includes('[world]'), 'the world section must render without workspace details');
      assert.ok(detailHtml.includes('EXPANDED_EMBED_3'), 'embeds must render');
      assert.ok(detailHtml.includes('HISTORY_MSG_3'), 'historyAndTools must render');
      assert.ok(detailHtml.includes('Annotation finding #3'), 'diagnostic annotations must render');
      assert.match(detailHtml, /另沿用会话首轮前缀 25 tokens/, 'inherited prefix token totals must add numerically');
      assert.doesNotMatch(detailHtml, /另沿用会话首轮前缀 178 tokens/, 'inherited prefix token totals must not concatenate');

      const detailTabs = offlineVm.byId.get('detail')!.querySelectorAll('button[data-tab]');
      const scopeTab = detailTabs.find((tab) => tab.dataset.tab === 'scope');
      assert.ok(scopeTab);
      scopeTab!.click();
      await offlineVm.flush();
      const scopeHtml = offlineVm.byId.get('detail')!.innerHTML;
      assert.ok(scopeHtml.includes('SYSTEM_PROMPT_3'), 'scope tab must retain system prompt');
      assert.ok(scopeHtml.includes('[memory]'), 'scope tab must retain the folded memory section');
      assert.ok(scopeHtml.includes('scope-table') && scopeHtml.includes('笔记 ID'), 'scope tab must render memory scope table');
      assert.doesNotMatch(scopeHtml, /HANDOFF_BODY_3|\[world\]|HISTORY_MSG_3/, 'scope tab must filter unrelated sections');

      const worldTab = offlineVm.byId.get('detail')!.querySelectorAll('button[data-tab]').find((tab) => tab.dataset.tab === 'world');
      assert.ok(worldTab);
      worldTab!.click();
      await offlineVm.flush();
      const worldHtml = offlineVm.byId.get('detail')!.innerHTML;
      assert.ok(worldHtml.includes('HANDOFF_BODY_3'), 'world tab must show handoff');
      assert.ok(worldHtml.includes('[world]'), 'world tab must show the folded world snapshot');
      assert.ok(worldHtml.includes('data-compare-card'), 'world tab must render adjacent-turn diff card');
      assert.ok(worldHtml.includes('diff-del') && worldHtml.includes('HANDOFF_BODY_2'), 'world tab diff must show removed previous handoff line');
      assert.ok(worldHtml.includes('diff-add') && worldHtml.includes('HANDOFF_BODY_3'), 'world tab diff must show added current handoff line');
      assert.doesNotMatch(worldHtml, /HISTORY_MSG_3/, 'world tab must filter unrelated input history');
      assert.doesNotMatch(worldHtml, /data-diff-layer="memory"/, 'unchanged published memory layer must not emit a noisy diff block');

      // Toolbar filter: handoff (2 of 3 turns)
      offlineVm.filterButtons[1]!.click();
      await offlineVm.flush();
      assert.equal(offlineVm.filterButtons[1]!.classList.contains('active'), true);
      assert.equal(offlineVm.filterButtons[0]!.classList.contains('active'), false);
      assert.equal(offlineVm.getTurnNodes().length, 2);

      // Toolbar filter: annotated (1 of 3 turns)
      offlineVm.filterButtons[2]!.click();
      await offlineVm.flush();
      assert.equal(offlineVm.filterButtons[2]!.classList.contains('active'), true);
      assert.equal(offlineVm.getTurnNodes().length, 1);
      assert.equal(offlineVm.getTurnNodes()[0]!.dataset.id, seeded[2]!.msgId);

      // Offline ATIF export works locally with 0 fetch calls
      offlineVm.byId.get('exportAtif')!.click();
      await offlineVm.flush();
      assert.equal(offlineFetchCalls, 0);
      assert.equal(offlineVm.savedDownloads.length, 1);
      assert.equal(offlineVm.savedDownloads[0]!.name, 'traces.atif.json');
      const localAtif = JSON.parse(offlineVm.savedDownloads[0]!.text) as { schema_version: string; steps: unknown[] };
      assert.equal(localAtif.schema_version, 'ATIF-v1.8');
      assert.equal(localAtif.steps.length, 1);

      // Back to all turns
      offlineVm.filterButtons[0]!.click();
      await offlineVm.flush();
      assert.equal(offlineVm.getTurnNodes().length, 3);

      // 2. Live /traces?issue=I2&turn=turn-0003 forwards filters to overview & export and auto-selects turn
      const livePageRes = await fetch(`${stack.baseUrl}/traces`);
      assert.equal(livePageRes.status, 200);
      const liveHtml = await livePageRes.text();
      const requestedUrls: string[] = [];
      const liveVm = runTracesScriptInVm(liveHtml, {
        origin: stack.baseUrl,
        search: `?issue=I2&turn=${seeded[2]!.turnId}`,
        fetchImpl: async (rawUrl: string | URL) => {
          const fullUrl = new URL(String(rawUrl), stack.baseUrl);
          requestedUrls.push(fullUrl.pathname + fullUrl.search);
          const resp = await fetch(fullUrl);
          const body = await resp.text();
          return {
            ok: resp.ok,
            status: resp.status,
            text: async () => body,
            json: async () => JSON.parse(body),
          };
        },
      });
      await waitForCondition(() => liveVm.byId.get('detail')!.innerHTML.includes('SYSTEM_PROMPT_3'));
      assert.ok(
        requestedUrls.some((u) => u.startsWith('/api/traces/overview?') && u.includes('issueId=I2') && !u.includes('turnId=')),
        `expected overview request to scope by issueId without collapsing timeline via turnId, got: ${JSON.stringify(requestedUrls)}`,
      );
      assert.ok(
        requestedUrls.some((u) => u === `/api/traces/turns/${encodeURIComponent(seeded[2]!.msgId)}?issueId=${['I', '2'].join('')}`),
        `expected auto-select to load turn detail, got: ${JSON.stringify(requestedUrls)}`,
      );
      assert.ok(liveVm.byId.get('detail')!.innerHTML.includes('SYSTEM_PROMPT_3'));

      // Live export preserves issueId filter (never leaks I1 turns into I2 export)
      liveVm.byId.get('exportHtml')!.click();
      await waitForCondition(() => liveVm.savedDownloads.length >= 1);
      const exportUrl = requestedUrls.find((u) => u.startsWith('/api/traces/export?') && u.includes('format=html'));
      assert.ok(exportUrl && exportUrl.includes('issueId=I2'), `expected HTML export to preserve issueId=I2, got: ${exportUrl}`);
      assert.equal(liveVm.savedDownloads.length, 1);
      assert.ok(liveVm.savedDownloads[0]!.text.includes('SYSTEM_PROMPT_3'));
      assert.equal(liveVm.savedDownloads[0]!.text.includes('SYSTEM_PROMPT_1'), false, 'must not leak I1 into I2 export');

      // 3. Vite dev proxy includes /traces alongside /api and /deliverables
      const viteConfigSource = fs.readFileSync(path.join(REPO_ROOT, 'apps/console/vite.config.ts'), 'utf8');
      assert.match(viteConfigSource, /"\/traces"\s*:\s*gatewayProxy/, 'apps/console/vite.config.ts must proxy /traces to gatewayProxy');
    } finally {
      await stack.cleanup();
    }
  });

  it('supports mobile overflow guard, offline file:// filtering, dark-mode handoff/persistence, keyboard a11y, and multi-request context sizes', async (t) => {
    const baseTs = 1_762_000_000_000;
    const stack = await startGatewayStack({
      prefix: 'leaf-traces-ux-a11y-',
      seed(db, paths) {
        db.raw.exec(`
          INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
            VALUES ('agent1', 'root', 'Master', NULL, 'idle', ${baseTs}),
                   ('worker1', 'worker', 'Worker Alpha', 'agent1', 'idle', ${baseTs + 1});
          INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
            VALUES ('I1', 1, 'Very long issue title that must truncate cleanly inside mobile select controls', '', 'doing', 2, 'agent1', ${baseTs}, ${baseTs}, '{}'),
                   ('I2', 2, 'Second issue', '', 'doing', 2, 'worker1', ${baseTs + 1}, ${baseTs + 1}, '{}');
        `);

        // Multi-request turn on agent1 / I1
        const storeBlob = (text: string) => {
          const w = writeTraceBlobAtomic(paths.tracesDir, Buffer.from(text, 'utf8'));
          return { sha: w.sha256, ref: `${TRACE_TEXT_REF}${w.sha256}` };
        };
        const b1 = storeBlob('SYS_REQ_1');
        const b2 = storeBlob('SYS_REQ_2');
        const manifest: TurnContextManifest = {
          version: 1,
          requests: [
            {
              mode: 'api',
              kind: 'main',
              model: 'gpt-test',
              at: baseTs + 3000,
              systemPrompt: b1.ref,
              memories: { block: null, included: [], excluded: [] },
              compactHandoff: null,
              worldSnapshot: null,
              embeds: [],
              historyAndTools: { messages: [{ role: 'user', content: 'step 1' }] },
              steps: [],
              response: 'RESP_1',
              sizes: {
                system: { chars: 100, estimatedTokens: 25 },
                memory: { chars: 40, estimatedTokens: 10 },
                handoff: { chars: 0, estimatedTokens: 0 },
                world: { chars: 60, estimatedTokens: 15 },
                embed: { chars: 0, estimatedTokens: 0 },
                history: { chars: 200, estimatedTokens: 50 },
              },
            },
            {
              mode: 'api',
              kind: 'tool-followup',
              model: 'gpt-test',
              at: baseTs + 3100,
              systemPrompt: b2.ref,
              memories: { block: null, included: [], excluded: [] },
              compactHandoff: null,
              worldSnapshot: null,
              embeds: [],
              historyAndTools: { messages: [{ role: 'user', content: 'step 2' }] },
              steps: [],
              response: 'RESP_2',
              sizes: {
                system: { chars: 100, estimatedTokens: 25 },
                memory: { chars: 40, estimatedTokens: 10 },
                handoff: { chars: 0, estimatedTokens: 0 },
                world: { chars: 20, estimatedTokens: 5 },
                embed: { chars: 80, estimatedTokens: 20 },
                history: { chars: 500, estimatedTokens: 125 },
              },
            },
          ],
        };
        const manifestSha = writeTraceBlobAtomic(paths.tracesDir, Buffer.from(JSON.stringify(manifest), 'utf8')).sha256;
        db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
           VALUES ('msg-multi-1', 'agent1', 'turn-multi-1', 'assistant', 'assistant', 'Multi request turn', ?, ?)`,
        ).run(
          baseTs + 3000,
          JSON.stringify({
            contextManifestCasSha256: manifestSha,
            contextSummary: {
              mode: 'api',
              model: 'gpt-test',
              requestCount: 2,
              hasHandoff: false,
              issueIds: ['I1'],
              actorName: 'Master',
              parentId: null,
            },
            contextSizes: {
              system: { chars: 200, estimatedTokens: 50 },
              memory: { chars: 80, estimatedTokens: 20 },
              handoff: { chars: 0, estimatedTokens: 0 },
              world: { chars: 80, estimatedTokens: 20 },
              embed: { chars: 80, estimatedTokens: 20 },
              history: { chars: 700, estimatedTokens: 175 },
            },
          }),
        );
        const insRef = db.raw.prepare(`INSERT OR IGNORE INTO trace_context_refs (message_id, sha256) VALUES (?, ?)`);
        for (const sha of [manifestSha, b1.sha, b2.sha]) insRef.run('msg-multi-1', sha);

        seedTracedTurn(db, paths.tracesDir, {
          index: 2, actorId: 'worker1', actorName: 'Worker Alpha', issueId: 'I1',
          hasHandoff: true, withAnnotation: false, createdAt: baseTs + 2000,
        });
        seedTracedTurn(db, paths.tracesDir, {
          index: 3, actorId: 'worker1', actorName: 'Worker Alpha', issueId: 'I2',
          hasHandoff: true, withAnnotation: true, createdAt: baseTs + 1000,
        });
      },
    });
    t.after(stack.cleanup);

    // 1. HTML includes head theme-init script, mobile select overflow guards, and focus-visible rules
    const liveHtml = await (await fetch(`${stack.baseUrl}/traces`)).text();
    assert.match(liveHtml, /<script data-theme-init>[\s\S]*?<\/script><style>/, 'theme bootstrap script must run in <head>');
    assert.match(liveHtml, /\.select-wrap select\{flex:1 1 0;width:0;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis\}/);
    assert.match(liveHtml, /button:focus-visible,select:focus-visible,\.back:focus-visible,\.turn:focus-visible/);

    // 2. Offline file:// export hides back link, filters client-side with 0 navigations/fetches, honors initial query params, and shows summed request sizes
    const exportedHtml = await (await fetch(`${stack.baseUrl}/api/traces/export?format=html&profile=published`)).text();
    let offlineFetches = 0;
    const offlineVm = runTracesScriptInVm(exportedHtml, {
      protocol: 'file:',
      href: 'file:///tmp/traces.html',
      prefersDark: true,
      fetchImpl: async () => {
        offlineFetches += 1;
        throw new Error('offline must not fetch');
      },
    });
    await offlineVm.flush();
    assert.equal(offlineFetches, 0);
    assert.equal(offlineVm.documentElement.dataset.theme, 'dark');
    assert.equal(offlineVm.byId.get('backLink')!.style.display, 'none');
    assert.equal(offlineVm.byId.get('backLink')!.getAttribute('href'), null);
    assert.equal(offlineVm.getTurnNodes().length, 3);
    // Semantic focusable <button> turns
    assert.match(offlineVm.byId.get('turns')!.innerHTML, /<button type="button" class="turn active" data-id="msg-multi-1" aria-current="true">/);

    // The full-turn view sums both requests. The request picker measures just that request.
    const multiDetail = offlineVm.byId.get('detail')!.innerHTML;
    assert.match(multiDetail, /API 直连/);
    assert.match(multiDetail, /本轮 2 次请求共新增 1140 字符 · 285 tokens（含前文共 2 轮未压缩上下文）/);
    const req2Btn = offlineVm.byId.get('detail')!.querySelectorAll('button[data-req]').find((b) => b.dataset.req === '1');
    assert.ok(req2Btn, 'expected per-request scope button for request 2');
    req2Btn!.click();
    await offlineVm.flush();
    assert.match(offlineVm.byId.get('detail')!.innerHTML, /请求 2 新增 740 字符 · 185 tokens/);

    // Filter pill aria-pressed synchronization
    offlineVm.filterButtons[1]!.click();
    await offlineVm.flush();
    assert.equal(offlineVm.filterButtons[0]!.getAttribute('aria-pressed'), 'false');
    assert.equal(offlineVm.filterButtons[1]!.getAttribute('aria-pressed'), 'true');
    assert.equal(offlineVm.filterButtons[2]!.getAttribute('aria-pressed'), 'false');
    offlineVm.filterButtons[0]!.click();
    await offlineVm.flush();
    assert.equal(offlineVm.filterButtons[0]!.getAttribute('aria-pressed'), 'true');
    assert.equal(offlineVm.filterButtons[1]!.getAttribute('aria-pressed'), 'false');

    // Client-side actor & issue select filtering on file:// without page reload
    const actorSelect = offlineVm.byId.get('actorSelect')!;
    const issueSelect = offlineVm.byId.get('issueSelect')!;
    actorSelect.value = 'worker1';
    actorSelect.onchange?.();
    await offlineVm.flush();
    assert.equal(offlineVm.navigations.length, 0, 'offline select filter must not trigger location.href navigation');
    assert.equal(offlineVm.getTurnNodes().length, 2);
    assert.equal(offlineVm.documentElement.dataset.theme, 'dark');

    issueSelect.value = 'I2';
    issueSelect.onchange?.();
    await offlineVm.flush();
    assert.equal(offlineVm.navigations.length, 0);
    assert.equal(offlineVm.getTurnNodes().length, 1);
    assert.equal(offlineVm.getTurnNodes()[0]!.dataset.id, 'msg-trace-0003');

    // Direct open of file:// with query params filters immediately on boot()
    const offlineQueryVm = runTracesScriptInVm(exportedHtml, {
      protocol: 'file:',
      href: 'file:///tmp/traces.html?actorId=worker1&issueId=I1',
      fetchImpl: async () => { throw new Error('offline must not fetch'); },
    });
    await offlineQueryVm.flush();
    assert.equal(offlineQueryVm.getTurnNodes().length, 1);
    assert.equal(offlineQueryVm.getTurnNodes()[0]!.dataset.id, 'msg-trace-0002');

    // 3. Live viewer inherits Console localStorage 'leaf.theme' = 'dark' and keeps dark across selector changes without reload
    const storage = new Map<string, string>([['leaf.theme', 'dark']]);
    const liveVm = runTracesScriptInVm(liveHtml, {
      origin: stack.baseUrl,
      href: `${stack.baseUrl}/traces`,
      storage,
      prefersDark: false,
      fetchImpl: async (rawUrl: string | URL) => {
        const resp = await fetch(new URL(String(rawUrl), stack.baseUrl));
        const body = await resp.text();
        return { ok: resp.ok, status: resp.status, text: async () => body, json: async () => JSON.parse(body) };
      },
    });
    await waitForCondition(() => liveVm.getTurnNodes().length === 3);
    assert.equal(liveVm.documentElement.dataset.theme, 'dark', 'live viewer must inherit Console leaf.theme=dark');
    assert.equal(liveVm.byId.get('backLink')!.style.display, undefined);
    const liveActorSelect = liveVm.byId.get('actorSelect')!;
    liveActorSelect.value = 'worker1';
    liveActorSelect.onchange?.();
    await waitForCondition(() => liveVm.getTurnNodes().length === 2);
    assert.equal(liveVm.navigations.length, 0, 'live actor filter must update in-place without flashing/reloading');
    assert.equal(liveVm.documentElement.dataset.theme, 'dark');
    assert.ok(liveVm.historyUpdates.some((u) => u.includes('actorId=worker1')));

    // Manual theme toggle updates leaf.traces.theme and aria-pressed
    liveVm.byId.get('theme')!.click();
    assert.equal(liveVm.documentElement.dataset.theme, 'light');
    assert.equal(liveVm.byId.get('theme')!.getAttribute('aria-pressed'), 'false');
    assert.equal(liveVm.storageMap.get('leaf.traces.theme'), 'light');
    storage.delete('leaf.traces.theme');
    liveVm.storageChanged('leaf.traces.theme');
    assert.equal(liveVm.documentElement.dataset.theme, 'dark');
    storage.set('leaf.theme', 'system');
    liveVm.storageChanged('leaf.theme');
    assert.equal(liveVm.documentElement.dataset.theme, 'light');
  });

  it('creates search_temporal without superseded_by on new DBs and remains forward-compatible with legacy DBs that retain superseded_by', () => {
    const dir = makeTmpDir('leaf-temporal-compat-');
    const freshPath = path.join(dir, 'fresh.db');
    const legacyPath = path.join(dir, 'legacy.db');

    const freshDb = openKernelDb(freshPath);
    try {
      const freshCols = (freshDb.raw.prepare('PRAGMA table_info(search_temporal)').all() as Array<{ name: string }>).map((c) => c.name);
      assert.equal(freshCols.includes('superseded_by'), false, 'new DB search_temporal must not define write-only superseded_by');
      assert.ok(freshCols.includes('valid_at') && freshCols.includes('invalid_at') && freshCols.includes('updated_at'));
    } finally {
      freshDb.close();
    }

    // Create a DB, inject legacy superseded_by column on search_temporal, reopen and write issues & notes
    const initLegacy = openKernelDb(legacyPath);
    initLegacy.raw.exec('ALTER TABLE search_temporal ADD COLUMN superseded_by TEXT;');
    initLegacy.close();

    const reopened = openKernelDb(legacyPath);
    try {
      const legacyCols = (reopened.raw.prepare('PRAGMA table_info(search_temporal)').all() as Array<{ name: string }>).map((c) => c.name);
      assert.equal(legacyCols.includes('superseded_by'), true, 'legacy column remains untouched without table rebuild');

      const now = Date.now();
      reopened.inTransaction(() => {
        reopened.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES ('I10', 10, 'Legacy temporal test', 'Body', 'doing', 2, ?, ?, '{}')`,
        ).run(now, now);
        indexIssueByIdInTx(reopened.raw, 'I10');

        reopened.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('note1', 'root', 'assistant', 'note', 'Note 1', ?, ?)`,
        ).run(now, JSON.stringify({ supersededBy: 'note2', invalidAt: now + 10 }));
        indexMessageMetaInTx(reopened.raw, {
          id: 'note1',
          kind: 'note',
          actorId: 'root',
          summary: 'Note 1',
          content: 'Note 1 content',
          meta: JSON.stringify({ supersededBy: 'note2', invalidAt: now + 10 }),
        });
      });

      const issueRow = reopened.raw.prepare(
        `SELECT valid_at, invalid_at FROM search_temporal WHERE entity_kind = 'issue' AND entity_id = 'I10'`,
      ).get() as { valid_at: number; invalid_at: number | null } | undefined;
      assert.ok(issueRow && issueRow.valid_at === now && issueRow.invalid_at === null);

      const edgeRow = reopened.raw.prepare(
        `SELECT src_id, dst_id FROM search_edges WHERE edge_type = 'supersedes' AND dst_id = 'note1'`,
      ).get() as { src_id: string; dst_id: string } | undefined;
      assert.equal(edgeRow?.src_id, 'note2', 'supersedes graph edge must still be populated');
    } finally {
      reopened.close();
    }
  });
});

class SlowBackpressureWritable extends Writable {
  statusCode = 200;
  readonly headers = new Map<string, string>();
  readonly chunks: string[] = [];
  backpressureCount = 0;
  writesWhileWaitingForDrain = 0;
  writeCalls = 0;
  private waitingForDrain = false;
  private readonly delayMs: number;
  private readonly abortAfterWrites?: number;

  constructor(opts: { highWaterMark?: number; delayMs?: number; abortAfterWrites?: number } = {}) {
    super({ highWaterMark: opts.highWaterMark ?? 256, decodeStrings: false });
    this.delayMs = opts.delayMs ?? 2;
    this.abortAfterWrites = opts.abortAfterWrites;
    this.on('drain', () => {
      this.waitingForDrain = false;
    });
  }

  setHeader(name: string, value: string): void {
    this.headers.set(name.toLowerCase(), value);
  }

  override write(
    chunk: any,
    encoding?: BufferEncoding | ((error: Error | null | undefined) => void),
    cb?: (error: Error | null | undefined) => void,
  ): boolean {
    if (this.waitingForDrain) {
      this.writesWhileWaitingForDrain += 1;
    }
    this.writeCalls += 1;
    const ok = super.write(chunk, encoding as never, cb as never);
    if (!ok) {
      this.backpressureCount += 1;
      this.waitingForDrain = true;
    }
    if (this.abortAfterWrites !== undefined && this.writeCalls >= this.abortAfterWrites && !this.destroyed) {
      setImmediate(() => {
        if (!this.destroyed) this.destroy();
      });
    }
    return ok;
  }

  override _write(chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
    setTimeout(() => callback(null), this.delayMs);
  }

  text(): string {
    return this.chunks.join('');
  }
}

describe('Traces index query plans, bounded actor directories, and export backpressure', () => {
  it('creates trace context indexes on fresh DBs and migrates pre-existing DBs cleanly even with malformed meta rows', () => {
    const dir = makeTmpDir('leaf-trace-idx-migrate-');
    const dbPath = path.join(dir, 'state.db');
    const expectedIndexes = [
      'idx_messages_context_created',
      'idx_messages_context_primary_issue',
      'idx_messages_context_multi_issue',
    ] as const;

    const getIndexNames = (db: ReturnType<typeof openKernelDb>): Set<string> => {
      const rows = db.raw
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (?, ?, ?)`)
        .all(...expectedIndexes) as Array<{ name: string }>;
      return new Set(rows.map((row) => String(row.name)));
    };

    let db = openKernelDb(dbPath);
    try {
      const fresh = getIndexNames(db);
      for (const name of expectedIndexes) {
        assert.ok(fresh.has(name), `fresh DB must contain ${name}`);
      }
      const parentIdxSql = String(
        (db.raw.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_actors_parent'`).get() as { sql?: string } | undefined)?.sql ?? '',
      );
      assert.match(parentIdxSql, /parent_id\s*,\s*updated_at\s+DESC/i);

      // Simulate pre-existing DB without the new indexes and with a malformed meta row.
      for (const name of expectedIndexes) {
        db.raw.exec(`DROP INDEX ${name};`);
      }
      db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES ('malformed-row', 'root', 'assistant', 'assistant', 'bad', 100, ?)`,
      ).run('{broken "contextManifestCasSha256"');
      assert.equal(getIndexNames(db).size, 0);
      db.close();

      db = openKernelDb(dbPath);
      const migrated = getIndexNames(db);
      for (const name of expectedIndexes) {
        assert.ok(migrated.has(name), `migrated DB must backfill ${name}`);
      }
      const kept = db.raw.prepare(`SELECT id FROM messages_meta WHERE id = 'malformed-row'`).get() as { id?: string } | undefined;
      assert.equal(kept?.id, 'malformed-row');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('eliminates full-history scans and temp B-Tree sorts on 50,000 messages and bounds 2,031 actors in traceOverview', () => {
    const dir = makeTmpDir('leaf-trace-scale-50k-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    const baseTs = 1_765_000_000_000;
    const sha = 'b'.repeat(64);
    try {
      db.inTransaction(() => {
        const insActor = db.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, issue_id, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        insActor.run('agent1', 'root', 'Master', null, 'idle', null, baseTs + 900_000);
        for (let i = 1; i <= 30; i += 1) {
          const status = i % 3 === 0 ? 'running' : i % 3 === 1 ? 'waiting' : 'idle';
          insActor.run(`worker-active-${String(i).padStart(2, '0')}`, 'worker', `Active ${i}`, 'agent1', status, `I${i}`, baseTs + 800_000 + i);
        }
        for (let i = 1; i <= 2000; i += 1) {
          insActor.run(
            `worker-exited-${String(i).padStart(4, '0')}`,
            'worker',
            `Exited ${i}`,
            'agent1',
            'exited',
            `I${((i - 1) % 100) + 1}`,
            baseTs + i,
          );
        }

        const insIssue = db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, '', ?, 2, 'agent1', ?, ?, '{}')`,
        );
        for (let i = 1; i <= 100; i += 1) {
          insIssue.run(`I${i}`, i, `Scale Issue ${i}`, i <= 10 ? 'doing' : 'done', baseTs + i, baseTs + i);
        }

        const insMsg = db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insRef = db.raw.prepare(
          `INSERT INTO trace_context_refs (message_id, sha256) VALUES (?, ?)`,
        );
        const sizes = {
          system: { chars: 100, estimatedTokens: 25 },
          memory: { chars: 80, estimatedTokens: 20 },
          handoff: { chars: 0, estimatedTokens: 0 },
          world: { chars: 60, estimatedTokens: 15 },
          embed: { chars: 40, estimatedTokens: 10 },
          history: { chars: 120, estimatedTokens: 30 },
        };

        for (let i = 1; i <= 50_000; i += 1) {
          if (i % 5 === 0) {
            const turnSeq = i / 5;
            const actorId = turnSeq % 20 === 0
              ? 'agent1'
              : `worker-exited-${String(((turnSeq - 1) % 2000) + 1).padStart(4, '0')}`;
            const primaryIssue = `I${((turnSeq - 1) % 100) + 1}`;
            const issueIds = turnSeq % 250 === 0 ? [primaryIssue, 'I42'] : [primaryIssue];
            const msgId = `msg-scale-${String(turnSeq).padStart(5, '0')}`;
            const meta = JSON.stringify({
              contextManifestCasSha256: sha,
              contextSummary: {
                mode: 'api',
                model: 'gpt-scale',
                requestCount: 1,
                hasHandoff: false,
                issueIds,
                actorName: actorId,
                parentId: actorId === 'agent1' ? null : 'agent1',
              },
              contextSizes: sizes,
            });
            insMsg.run(msgId, actorId, `turn-scale-${turnSeq}`, 'assistant', 'assistant', `summary ${turnSeq}`, baseTs + i, meta);
            insRef.run(msgId, sha);
          } else {
            insMsg.run(`msg-plain-${i}`, 'agent1', null, 'user', 'input', 'plain', baseTs + i, '{}');
          }
        }
      });
      db.raw.exec('ANALYZE;');

      const explain = (query: { sql: string; args: Array<string | number> }): string =>
        (db.raw.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.args) as Array<{ detail: string }>)
          .map((row) => row.detail)
          .join('\n');

      // 1. Default unfiltered page 1 must use idx_messages_context_created with zero TEMP B-TREE sort
      const defaultQuery = buildTraceTurnsQuery({});
      const defaultPlan = explain(defaultQuery);
      assert.match(defaultPlan, /idx_messages_context_created/, `expected idx_messages_context_created, got:\n${defaultPlan}`);
      assert.doesNotMatch(defaultPlan, /USE TEMP B-TREE FOR ORDER BY/i, `unexpected temp B-Tree sort:\n${defaultPlan}`);
      assert.doesNotMatch(defaultPlan, /idx_messages_context(?:\s|$)/, `must not scan actor-leading idx_messages_context:\n${defaultPlan}`);

      const tDefaultStart = performance.now();
      const page1 = listTraceTurnsPage(db.raw, {});
      const tDefaultMs = performance.now() - tDefaultStart;
      assert.equal(page1.turns.length, DEFAULT_TRACE_TURN_LIMIT);
      assert.equal(page1.hasMore, true);
      assert.ok(page1.nextCursor);
      assert.ok(tDefaultMs < 150, `expected bounded default page latency <150ms, got ${tDefaultMs.toFixed(2)}ms`);

      // 2. Cursor page 2 must seek directly into idx_messages_context_created with zero TEMP B-TREE sort
      const cursorQuery = buildTraceTurnsQuery({ cursor: page1.nextCursor! });
      const cursorPlan = explain(cursorQuery);
      assert.match(cursorPlan, /SEARCH m USING INDEX idx_messages_context_created/, `expected index seek on cursor, got:\n${cursorPlan}`);
      assert.doesNotMatch(cursorPlan, /USE TEMP B-TREE FOR ORDER BY/i, `unexpected temp B-Tree on cursor:\n${cursorPlan}`);
      const page2 = listTraceTurnsPage(db.raw, { cursor: page1.nextCursor! });
      assert.equal(page2.turns.length, DEFAULT_TRACE_TURN_LIMIT);
      const page1Ids = new Set(page1.turns.map((turn) => turn.messageId));
      assert.ok(page2.turns.every((turn) => !page1Ids.has(turn.messageId)));
      assert.ok(page2.turns[0]!.createdAt < page1.turns.at(-1)!.createdAt);

      // 3. issueId filter must use primary-issue seek + narrow multi-issue index and match both primary & secondary hits
      const issueQuery = buildTraceTurnsQuery({ issueId: 'I42', limit: 200 });
      const issuePlan = explain(issueQuery);
      assert.match(issuePlan, /idx_messages_context_primary_issue/, `expected primary issue index, got:\n${issuePlan}`);
      assert.match(issuePlan, /idx_messages_context_multi_issue/, `expected multi issue index, got:\n${issuePlan}`);

      const tIssueStart = performance.now();
      const issuePage = listTraceTurnsPage(db.raw, { issueId: 'I42', limit: 200 });
      const tIssueMs = performance.now() - tIssueStart;
      assert.ok(tIssueMs < 150, `expected bounded issueId latency <150ms, got ${tIssueMs.toFixed(2)}ms`);
      // 100 primary turns where (turnSeq-1)%100+1 == 42 + 40 multi-issue turns (turnSeq % 250 == 0, none of which has primary I42)
      assert.equal(issuePage.turns.length, 140);
      assert.equal(new Set(issuePage.turns.map((t) => t.messageId)).size, 140, 'issue filter must not emit duplicate rows');
      assert.ok(issuePage.turns.some((t) => t.issueIds.length === 1 && t.issueIds[0] === 'I42'));
      assert.ok(issuePage.turns.some((t) => t.issueIds.length === 2 && t.issueIds[1] === 'I42'));

      // 4. Delegated actor links on root turns must be bounded (in-page actors + capped active/recent children, never all 2,000 exited workers)
      const rootTurn = page1.turns.find((turn) => turn.actorId === 'agent1');
      assert.ok(rootTurn, 'expected a root turn on page 1');
      assert.ok(
        rootTurn.delegatedActors.length <= DEFAULT_TRACE_TURN_LIMIT + 33,
        `expected bounded delegatedActors, got ${rootTurn.delegatedActors.length}`,
      );
      assert.equal(
        rootTurn.delegatedActors.some((actor) => actor.id === 'worker-exited-0001'),
        false,
        'root delegatedActors must not pull ancient unrelated exited workers',
      );

      // 5. traceOverview must bound actors instead of returning all 2,031 historical workers
      const tOverviewStart = performance.now();
      const liveOverview = traceOverview(db.raw, page1.turns, { includeRecent: true });
      const tOverviewMs = performance.now() - tOverviewStart;
      assert.ok(tOverviewMs < 150, `expected bounded traceOverview latency <150ms, got ${tOverviewMs.toFixed(2)}ms`);
      const actorIds = new Set(liveOverview.actors.map((a) => a.id));
      assert.ok(actorIds.has('agent1'), 'live overview must include root actor');
      for (let i = 1; i <= 30; i += 1) {
        assert.ok(actorIds.has(`worker-active-${String(i).padStart(2, '0')}`), `missing active worker ${i}`);
      }
      for (const turn of page1.turns) {
        assert.ok(actorIds.has(turn.actorId), `missing page turn actor ${turn.actorId}`);
      }
      assert.ok(actorIds.has('worker-exited-2000'), 'live overview must include recent exited actor');
      assert.equal(actorIds.has('worker-exited-0001'), false, 'live overview must not pull ancient unrelated exited actors');
      assert.ok(
        liveOverview.actors.length < 300,
        `expected bounded actor directory (<300), got ${liveOverview.actors.length} (total in DB: 2031)`,
      );

      // 6. Explicitly selected old exited actor stays available in live selector even with empty page
      const deepLinked = traceOverview(db.raw, [], {
        includeRecent: true,
        selectedActorId: 'worker-exited-0001',
        recentActorLimit: DEFAULT_RECENT_TRACE_ACTOR_LIMIT,
      });
      assert.ok(deepLinked.actors.some((a) => a.id === 'worker-exited-0001'), 'selected historical actor must remain selectable');
      assert.ok(deepLinked.actors.some((a) => a.id === 'agent1'), 'selected actor parent must remain selectable');

      // 7. Export overview (includeRecent=false) contains strictly actors from exported turns
      const exportOverview = traceOverview(db.raw, page1.turns, false);
      const expectedExportActors = new Set(page1.turns.map((turn) => turn.actorId));
      assert.deepEqual(new Set(exportOverview.actors.map((a) => a.id)), expectedExportActors);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('strictly awaits drain on slow Writable streams with zero dropped bytes and aborts early on client disconnect across html, json, and atif exports', async () => {
    const dir = makeTmpDir('leaf-trace-backpressure-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    const baseTs = 1_766_000_000_000;
    try {
      db.raw.prepare(
        `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`,
      ).run(baseTs);
      db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
         VALUES ('I1', 1, 'Backpressure Issue', '', 'doing', 2, 'agent1', ?, ?, '{}')`,
      ).run(baseTs, baseTs);

      const makeHeader = (index: number): TraceTurnHeader => ({
        mode: 'api',
        model: 'gpt-stream',
        requestCount: 1,
        hasHandoff: false,
        issueIds: ['I1'],
        actorName: 'Master',
        parentId: null,
        actorId: 'agent1',
        messageId: `bp-msg-${String(index).padStart(3, '0')}`,
        turnId: `bp-turn-${String(index).padStart(3, '0')}`,
        createdAt: baseTs + index * 1000,
        status: 'idle',
        sizes: {
          system: { chars: 4096, estimatedTokens: 1024 },
          memory: { chars: 0, estimatedTokens: 0 },
          handoff: { chars: 0, estimatedTokens: 0 },
          world: { chars: 0, estimatedTokens: 0 },
          embed: { chars: 0, estimatedTokens: 0 },
          history: { chars: 0, estimatedTokens: 0 },
        },
        annotationCount: 0,
        contextManifestCasSha256: 'c'.repeat(64),
        headline: `Turn ${index}`,
        preview: `Preview ${index}`,
        triggerPreview: `Trigger ${index}`,
        requestKinds: ['api·main'],
        delegatedActors: [],
      });

      const makeLoadedTurn = (header: TraceTurnHeader): TraceTurn => ({
        ...header,
        annotations: [],
        manifest: {
          version: 1,
          requests: [
            {
              mode: 'api',
              kind: 'main',
              model: 'gpt-stream',
              at: header.createdAt,
              systemPrompt: `PAYLOAD_${header.messageId}_${'Z'.repeat(4096)}_END`,
              memories: { block: null, included: [], excluded: [] },
              compactHandoff: null,
              worldSnapshot: null,
              embeds: [],
              historyAndTools: { messages: [] },
              steps: [{ kind: 'thinking', text: `STEP_${header.messageId}` }],
              response: `RESP_${header.messageId}_${'R'.repeat(1024)}`,
              sizes: header.sizes,
            },
          ],
        },
      });

      const fakeCtx = { store: { db: db.raw, tracesDir: dir } } as unknown as Parameters<typeof streamTraceExport>[0]['ctx'];

      // 1. Slow Writable completing all 16 turns across html, json, and atif with strict drain discipline
      const sixteenHeaders = Array.from({ length: 16 }, (_, idx) => makeHeader(idx + 1));
      for (const format of ['html', 'json', 'atif'] as const) {
        const res = new SlowBackpressureWritable({ highWaterMark: 256, delayMs: 2 });
        const finished = new Promise<void>((resolve, reject) => {
          const onFinish = () => { res.off('error', onError); resolve(); };
          const onError = (err: Error) => { res.off('finish', onFinish); reject(err); };
          res.once('finish', onFinish);
          res.once('error', onError);
        });
        await streamTraceExport(
          { ctx: fakeCtx, res: res as unknown as ExportWritableStream },
          sixteenHeaders,
          {
            profile: false,
            format,
            hasMore: false,
            nextCursor: null,
            loadTurn: async (header) => makeLoadedTurn(header),
          },
        );
        await finished;
        assert.ok(res.backpressureCount > 0, `${format} export must trigger write() === false backpressure`);
        assert.equal(res.writesWhileWaitingForDrain, 0, `${format} export must never write again before drain fires`);
        assert.equal(res.listenerCount('close'), 0, `${format} export must clean up close listeners`);
        assert.equal(res.listenerCount('error'), 0, `${format} export must clean up error listeners`);
        assert.equal(res.listenerCount('drain'), 1, `${format} export must leave only the test stream drain tracker`);

        const body = res.text();
        if (format === 'html') {
          assert.ok(body.startsWith('<!doctype html>'));
          assert.ok(body.endsWith('</html>'));
          const match = /const INITIAL=(\{[\s\S]*?\});let overview/.exec(body);
          assert.ok(match?.[1], 'HTML export must contain complete INITIAL JSON');
          const parsed = JSON.parse(match[1]) as { turns: TraceTurn[] };
          assert.equal(parsed.turns.length, 16);
          for (const header of sixteenHeaders) {
            assert.ok(body.includes(`PAYLOAD_${header.messageId}_${'Z'.repeat(4096)}_END`));
          }
        } else if (format === 'json') {
          const parsed = JSON.parse(body) as { turns: TraceTurn[] };
          assert.equal(parsed.turns.length, 16);
          for (let i = 0; i < 16; i += 1) {
            assert.equal(
              parsed.turns[i]!.manifest.requests[0]!.systemPrompt,
              `PAYLOAD_${sixteenHeaders[i]!.messageId}_${'Z'.repeat(4096)}_END`,
            );
          }
        } else {
          const parsed = JSON.parse(body) as { schema_version: string; steps: Array<{ message: string }> };
          assert.equal(parsed.schema_version, 'ATIF-v1.8');
          assert.equal(parsed.steps.length, 16);
          for (let i = 0; i < 16; i += 1) {
            assert.equal(parsed.steps[i]!.message, `RESP_${sixteenHeaders[i]!.messageId}_${'R'.repeat(1024)}`);
          }
        }
      }

      // 2. Mid-stream client disconnect aborts immediately and stops reading remaining turns
      const fortyHeaders = Array.from({ length: 40 }, (_, idx) => makeHeader(idx + 1));
      for (const format of ['html', 'json', 'atif'] as const) {
        let loadedCount = 0;
        const res = new SlowBackpressureWritable({ highWaterMark: 256, delayMs: 5, abortAfterWrites: 2 });
        await streamTraceExport(
          { ctx: fakeCtx, res: res as unknown as ExportWritableStream },
          fortyHeaders,
          {
            profile: false,
            format,
            hasMore: true,
            nextCursor: '1:1',
            loadTurn: async (header) => {
              loadedCount += 1;
              return makeLoadedTurn(header);
            },
          },
        );
        assert.ok(
          loadedCount < fortyHeaders.length,
          `${format} export must stop loading turns after disconnect (loaded ${loadedCount}/${fortyHeaders.length})`,
        );
        assert.equal(res.writesWhileWaitingForDrain, 0, `${format} abort path must still respect backpressure`);
        assert.equal(res.listenerCount('close'), 0, `${format} abort path must clean up close listeners`);
        assert.equal(res.listenerCount('error'), 0, `${format} abort path must clean up error listeners`);
      }

      // 3. Synchronous drain emitted inside write() never deadlocks createStreamWriteController
      const syncEmitter = new EventEmitter();
      const syncWritten: string[] = [];
      const syncStream: ExportWritableStream = {
        write(chunk: string): boolean {
          syncWritten.push(chunk);
          syncEmitter.emit('drain');
          return false;
        },
        end(chunk?: string): void {
          if (chunk) syncWritten.push(chunk);
        },
        on: (ev, fn) => syncEmitter.on(ev, fn),
        once: (ev, fn) => syncEmitter.once(ev, fn),
        off: (ev, fn) => syncEmitter.off(ev, fn),
      };
      const ctrl = createStreamWriteController(syncStream);
      try {
        assert.equal(await ctrl.write('chunk-1'), true);
        assert.equal(await ctrl.write('chunk-2'), true);
        await ctrl.end('tail');
      } finally {
        ctrl.dispose();
      }
      assert.deepEqual(syncWritten, ['chunk-1', 'chunk-2', 'tail']);
      assert.equal(syncEmitter.listenerCount('drain'), 0);
      assert.equal(syncEmitter.listenerCount('close'), 0);
      assert.equal(syncEmitter.listenerCount('error'), 0);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('authorizes loopback X-Leaf-Root-Token on /api/traces/* read and annotations endpoints under requireAuth while keeping editor tokens blocked', async (t) => {
    const rootSecret = 'trace-root-token-secret';
    const ownerPassphrase = 'trace-owner-passphrase';
    const editorToken = 'trace-editor-token';
    const baseTs = 1_767_000_000_000;
    const stack = await startGatewayStack({
      prefix: 'leaf-traces-root-auth-',
      gatewayOptions: {
        requireAuth: true,
        authPassphrase: ownerPassphrase,
        editorToken,
        env: { LEAF_ROOT_TOKEN_SECRET: rootSecret },
      },
      seed(db, paths) {
        db.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`,
        ).run(baseTs);
        db.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES ('worker-1', 'worker', 'Worker', 'agent1', 'idle', ?)`,
        ).run(baseTs);
        db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
           VALUES ('I1', 1, 'Trace auth test', '', 'doing', 2, 'agent1', ?, ?, '{}')`,
        ).run(baseTs, baseTs);
        seedTracedTurn(db, paths.tracesDir, {
          index: 1,
          actorId: 'agent1',
          actorName: 'Master',
          issueId: 'I1',
          hasHandoff: false,
          withAnnotation: false,
          createdAt: baseTs + 1000,
        });
      },
    });
    t.after(stack.cleanup);

    const rootHeaders = { 'x-leaf-root-token': mintRootToken('agent1', rootSecret, { actorKind: 'root' }) };
    const rootAliasHeaders = { 'x-leaf-root-token': mintRootToken('root', rootSecret, { actorKind: 'root' }) };
    const workerHeaders = { 'x-leaf-root-token': mintRootToken('worker-1', rootSecret, { actorKind: 'worker' }) };
    const editorHeaders = { Authorization: `Bearer ${editorToken}` };

    // 1. Valid root token succeeds across all trace read endpoints (including query params) and alias token.
    for (const [label, pathWithQuery, headers] of [
      ['overview', '/api/traces/overview?limit=10', rootHeaders],
      ['actor full', '/api/traces/actors/agent1?full=1', rootHeaders],
      ['actor alias', '/api/traces/actors/agent1?summary=0', rootAliasHeaders],
      ['turn detail', '/api/traces/turns/msg-trace-0001', rootHeaders],
      ['annotations list', '/api/traces/annotations?issueId=I1', rootHeaders],
      ['export json', '/api/traces/export?format=json&issueId=I1', rootHeaders],
    ] as const) {
      const res = await fetch(`${stack.baseUrl}${pathWithQuery}`, { headers });
      assert.equal(res.status, 200, `${label} should allow valid X-Leaf-Root-Token`);
    }

    // 2. Valid root token can create and delete trace annotations.
    const createRes = await fetch(`${stack.baseUrl}/api/traces/annotations`, {
      method: 'POST',
      headers: { ...rootHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        actor_id: 'agent1',
        message_id: 'msg-trace-0001',
        issue_id: 'I1',
        section: 'history',
        severity: 'info',
        tag: 'root-audit',
        summary: 'Root trace note',
        evidence_refs: ['turn:msg-trace-0001'],
      }),
    });
    assert.equal(createRes.status, 201, await createRes.clone().text());
    const created = (await createRes.json()) as { id: string };
    assert.ok(created.id);

    const delRes = await fetch(`${stack.baseUrl}/api/traces/annotations/${encodeURIComponent(created.id)}`, {
      method: 'DELETE',
      headers: rootHeaders,
    });
    assert.equal(delRes.status, 200);

    // 3. Worker/expired/invalid/proxied/browser-metadata root tokens, out-of-scope owner routes, disallowed methods, and traversal paths are rejected with 403.
    const expiredHeaders = { 'x-leaf-root-token': mintRootToken('agent1', rootSecret, { actorKind: 'root', nowMs: 1 }) };
    const wrongSecretHeaders = { 'x-leaf-root-token': mintRootToken('agent1', 'wrong-root-secret', { actorKind: 'root' }) };
    for (const [label, method, urlPath, headers, body] of [
      ['worker token', 'GET', '/api/traces/overview', workerHeaders, undefined],
      ['expired token', 'GET', '/api/traces/overview', expiredHeaders, undefined],
      ['wrong secret token', 'GET', '/api/traces/overview', wrongSecretHeaders, undefined],
      ['empty token', 'GET', '/api/traces/overview', { 'x-leaf-root-token': '' }, undefined],
      ['malformed token', 'GET', '/api/traces/overview', { 'x-leaf-root-token': 'not-a-root-token' }, undefined],
      ['invalid token on POST annotations', 'POST', '/api/traces/annotations', { ...wrongSecretHeaders, 'content-type': 'application/json' }, '{}'],
      ['forwarded header', 'GET', '/api/traces/overview', { ...rootHeaders, 'x-forwarded-for': '192.0.2.1' }, undefined],
      ['origin header', 'GET', '/api/traces/overview', { ...rootHeaders, origin: 'http://127.0.0.1:4318' }, undefined],
      ['sec-fetch-site header', 'GET', '/api/traces/overview', { ...rootHeaders, 'sec-fetch-site': 'cross-site' }, undefined],
      ['origin header on POST annotations', 'POST', '/api/traces/annotations', { ...rootHeaders, origin: 'http://127.0.0.1:4318', 'content-type': 'application/json' }, '{}'],
      ['html viewer', 'GET', '/traces', rootHeaders, undefined],
      ['unscoped bootstrap', 'GET', '/api/bootstrap', rootHeaders, undefined],
      ['owner provider-keys list', 'GET', '/api/settings/provider-keys', rootHeaders, undefined],
      ['owner provider-keys delete', 'DELETE', '/api/settings/provider-keys/openai', rootHeaders, undefined],
      ['owner workspace reset', 'POST', '/api/workspace/reset', { ...rootHeaders, 'content-type': 'application/json' }, '{}'],
      ['owner workspace export', 'GET', '/api/workspace/export', rootHeaders, undefined],
      ['owner workspace import', 'POST', '/api/workspace/import', { ...rootHeaders, 'content-type': 'application/json' }, '{}'],
      ['disallowed PUT annotations', 'PUT', '/api/traces/annotations', { ...rootHeaders, 'content-type': 'application/json' }, '{}'],
      ['disallowed POST overview', 'POST', '/api/traces/overview', { ...rootHeaders, 'content-type': 'application/json' }, '{}'],
      ['disallowed DELETE turn', 'DELETE', '/api/traces/turns/msg-trace-0001', rootHeaders, undefined],
      ['encoded traversal', 'GET', '/api/traces/actors/%2e%2e', rootHeaders, undefined],
      ['nested slash', 'GET', '/api/traces/actors/a%2fb', rootHeaders, undefined],
    ] as const) {
      const res = await fetch(`${stack.baseUrl}${urlPath}`, { method, headers, body });
      assert.equal(res.status, 403, `${label} must be rejected with 403`);
    }

    // 3b. JSON Content-Type CSRF guard still applies to POST /api/traces/annotations with valid root token.
    const wrongMediaRes = await fetch(`${stack.baseUrl}/api/traces/annotations`, {
      method: 'POST',
      headers: { ...rootHeaders, 'content-type': 'text/plain' },
      body: JSON.stringify({
        actor_id: 'agent1',
        message_id: 'msg-trace-0001',
        section: 'history',
        severity: 'info',
        tag: 'csrf',
        summary: 'wrong content type',
        evidence_refs: [],
      }),
    });
    assert.equal(wrongMediaRes.status, 415);

    // 3c. Non-loopback clients and unconfigured secret fail closed even with a valid root token.
    const authConfig = loadGatewayConfig({
      requireAuth: true,
      authPassphrase: ownerPassphrase,
      sessionSecret: 'test-session-secret-traces-auth',
    }, { LEAF_DATA_DIR: stack.dataDir });
    const unitAuth = new GatewayAuth(authConfig, { LEAF_ROOT_TOKEN_SECRET: rootSecret }, { rootActorId: () => 'agent1' });
    const remoteVerdict = unitAuth.admit({
      method: 'GET',
      url: '/api/traces/overview',
      headers: { 'x-leaf-root-token': rootHeaders['x-leaf-root-token'] },
      socket: { remoteAddress: '192.0.2.10' } as never,
    }, 'owner');
    assert.equal(remoteVerdict.ok, false);
    if (!remoteVerdict.ok) assert.equal(remoteVerdict.status, 403);

    const noSecretAuth = new GatewayAuth(authConfig, {}, { rootActorId: () => 'agent1' });
    const noSecretVerdict = noSecretAuth.admit({
      method: 'GET',
      url: '/api/traces/overview',
      headers: { 'x-leaf-root-token': rootHeaders['x-leaf-root-token'] },
      socket: { remoteAddress: '127.0.0.1' } as never,
    }, 'owner');
    assert.equal(noSecretVerdict.ok, false);
    if (!noSecretVerdict.ok) assert.equal(noSecretVerdict.status, 403);

    // 4. Editor tokens stay blocked (403) and anonymous requests stay blocked (401) across /api/traces/*.
    for (const urlPath of [
      '/traces',
      '/api/traces/overview',
      '/api/traces/actors/agent1?full=1',
      '/api/traces/turns/msg-trace-0001',
      '/api/traces/annotations',
      '/api/traces/export?format=json',
    ]) {
      const editorRes = await fetch(`${stack.baseUrl}${urlPath}`, { headers: editorHeaders });
      assert.equal(editorRes.status, 403, `editor must be blocked on ${urlPath}`);
      const anonRes = await fetch(`${stack.baseUrl}${urlPath}`);
      assert.equal(anonRes.status, 401, `anonymous must be blocked on ${urlPath}`);
    }
    const annotationPayload = JSON.stringify({
      actor_id: 'agent1',
      message_id: 'msg-trace-0001',
      section: 'history',
      severity: 'info',
      tag: 'blocked',
      summary: 'blocked',
      evidence_refs: [],
    });
    const editorPost = await fetch(`${stack.baseUrl}/api/traces/annotations`, {
      method: 'POST',
      headers: { ...editorHeaders, 'content-type': 'application/json' },
      body: annotationPayload,
    });
    assert.equal(editorPost.status, 403);
    const anonPost = await fetch(`${stack.baseUrl}/api/traces/annotations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: annotationPayload,
    });
    assert.equal(anonPost.status, 401);

    // 5. Login rate-limit protections remain intact on /api/traces/* for repeated invalid Bearer credentials.
    const rateLimitedAuth = new GatewayAuth(
      authConfig,
      { LEAF_ROOT_TOKEN_SECRET: rootSecret, LEAF_LOGIN_MAX_FAILURES: '2' },
      { rootActorId: () => 'agent1' },
    );
    for (let i = 0; i < 2; i += 1) {
      const r = rateLimitedAuth.admit({
        method: 'GET',
        url: '/api/traces/overview',
        headers: { authorization: 'Bearer wrong-passphrase' },
        socket: { remoteAddress: '198.51.100.7' } as never,
      }, 'owner');
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.status, 401);
    }
    const throttled = rateLimitedAuth.admit({
      method: 'GET',
      url: '/api/traces/overview',
      headers: { authorization: 'Bearer wrong-passphrase' },
      socket: { remoteAddress: '198.51.100.7' } as never,
    }, 'owner');
    assert.equal(throttled.ok, false);
    if (!throttled.ok) {
      assert.equal(throttled.status, 429);
      assert.equal(throttled.code, 'RATE_LIMITED');
    }
  });

  it('normalizes empty or whitespace issue_id on POST /api/traces/annotations in LAN passphrase mode while rejecting non-belonging issue_id', async (t) => {
    const rootSecret = 'trace-lan-root-secret';
    const baseTs = 1_767_500_000_000;
    const stack = await startGatewayStack({
      prefix: 'leaf-traces-lan-ann-',
      gatewayOptions: {
        authPassphrase: 'lan-mode-passphrase',
        env: { LEAF_ROOT_TOKEN_SECRET: rootSecret },
      },
      seed(db, paths) {
        db.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`,
        ).run(baseTs);
        db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
           VALUES ('I1', 1, 'Bound issue', '', 'doing', 2, 'agent1', ?, ?, '{}')`,
        ).run(baseTs, baseTs);
        seedTracedTurn(db, paths.tracesDir, {
          index: 1,
          actorId: 'agent1',
          actorName: 'Master',
          issueId: 'I1',
          hasHandoff: false,
          withAnnotation: false,
          createdAt: baseTs + 1000,
        });
        seedTracedTurn(db, paths.tracesDir, {
          index: 2,
          actorId: 'agent1',
          actorName: 'Master',
          issueId: null,
          hasHandoff: false,
          withAnnotation: false,
          createdAt: baseTs + 2000,
        });
      },
    });
    t.after(stack.cleanup);

    const rootHeaders = {
      'x-leaf-root-token': mintRootToken('agent1', rootSecret, { actorKind: 'root' }),
      'content-type': 'application/json',
    };

    // LAN passphrase mode implicitly enforces requireAuth for anonymous callers.
    const anonOverview = await fetch(`${stack.baseUrl}/api/traces/overview`);
    assert.equal(anonOverview.status, 401);
    const rootOverview = await fetch(`${stack.baseUrl}/api/traces/overview`, { headers: rootHeaders });
    assert.equal(rootOverview.status, 200);

    const postAnn = (payload: Record<string, unknown>) => fetch(`${stack.baseUrl}/api/traces/annotations`, {
      method: 'POST',
      headers: rootHeaders,
      body: JSON.stringify({
        actor_id: 'agent1',
        section: 'history',
        severity: 'info',
        tag: 'issue-id-check',
        summary: 'Normalize blank issue_id cleanly',
        evidence_refs: ['turn:check'],
        ...payload,
      }),
    });

    // 1. Unbound turn accepts "", whitespace-only "   ", and omitted issue_id, persisting issue_id: null.
    for (const [label, extra] of [
      ['empty string', { message_id: 'msg-trace-0002', issue_id: '' }],
      ['whitespace string', { message_id: 'msg-trace-0002', issue_id: '   ' }],
      ['omitted issue_id', { message_id: 'msg-trace-0002' }],
    ] as const) {
      const res = await postAnn(extra);
      assert.equal(res.status, 201, `${label} should succeed: ${await res.clone().text()}`);
      const created = (await res.json()) as { id: string; issue_id: string | null };
      assert.ok(created.id);
      assert.equal(created.issue_id, null, `${label} should normalize to null on unbound turn`);
    }

    // 2. Single-issue bound turn with "" normalizes to null and lets kernel resolve the turn's single bound issue.
    const boundBlankRes = await postAnn({ message_id: 'msg-trace-0001', issue_id: '' });
    assert.equal(boundBlankRes.status, 201, await boundBlankRes.clone().text());
    const boundBlank = (await boundBlankRes.json()) as { id: string; issue_id: string | null };
    assert.equal(boundBlank.issue_id, 'I1');

    // 3. Real non-belonging issue_id and non-string issue_id remain strictly rejected with 400 INVALID_PARAMS.
    for (const [label, extra] of [
      ['non-belonging on unbound turn', { message_id: 'msg-trace-0002', issue_id: 'I999' }],
      ['non-belonging on bound turn', { message_id: 'msg-trace-0001', issue_id: 'I999' }],
      ['non-string issue_id', { message_id: 'msg-trace-0001', issue_id: 123 }],
    ] as const) {
      const res = await postAnn(extra);
      assert.equal(res.status, 400, `${label} must be rejected with 400`);
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'INVALID_PARAMS');
    }
  });

  it('redacts credentials across live /api/traces/* endpoints and non-published JSON/HTML/ATIF exports while preserving structure and metadata', async (t) => {
    const baseTs = 1_768_000_000_000;
    const shortBearer = 'shortTok1234';
    const specialBearer = 's3cr3t!@#$%^&*+=~';
    const leafHeaderToken = 'leafHdr!@#9876';
    const leafRootHeaderToken = 'rootHdr!@#5432';
    const cookieSessionVal = 'session_cookie_val_9988';
    const syntheticPat = ['ghp', '0123456789abcdefABCDEF0123'].join('_');
    const envKeyVal = 'env_openai_trace_secret_77';

    const stack = await startGatewayStack({
      prefix: 'leaf-traces-redact-',
      seed(db, paths) {
        db.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', ?, 'idle', ?)`,
        ).run(`Coordinator Authorization: Bearer ${shortBearer}`, baseTs);
        db.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES ('worker-1', 'worker', ?, 'agent1', 'idle', ?)`,
        ).run(`Worker X-Leaf-Token: ${leafHeaderToken}`, baseTs + 1);
        db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
           VALUES ('I1', 1, ?, '', 'doing', 2, 'agent1', ?, ?, '{}')`,
        ).run(`Debug Authorization: Bearer ${specialBearer}`, baseTs, baseTs);

        for (const idx of [1, 2]) {
          seedTracedTurn(db, paths.tracesDir, {
            index: idx,
            actorId: 'agent1',
            actorName: `Coordinator Authorization: Bearer ${shortBearer}`,
            issueId: 'I1',
            hasHandoff: false,
            withAnnotation: idx === 1,
            createdAt: baseTs + idx * 1000,
            configureRequest(req) {
              req.systemPrompt = `System prompt OPENAI_API_KEY=${envKeyVal} keep-marker`;
              req.memories.block = `Memory Cookie: a=1; leaf_session=${cookieSessionVal}`;
              req.worldSnapshot = `<world>Authorization: Bearer ${specialBearer}</world>`;
              req.historyAndTools = {
                messages: [{ role: 'user', content: `X-Leaf-Root-Token: ${leafRootHeaderToken}` }],
                payload: {
                  headers: {
                    Authorization: `Bearer ${specialBearer}`,
                    'X-Leaf-Token': leafHeaderToken,
                  },
                },
              };
              req.steps = [
                { kind: 'thinking', text: `Inspect token ${syntheticPat}` },
                {
                  kind: 'tool',
                  callId: `call-redact-${idx}`,
                  toolName: 'bash',
                  input: {
                    cmd: `curl -H "Authorization: Bearer ${shortBearer}" -H "X-Leaf-Root-Token: ${leafRootHeaderToken}" https://api.example.invalid`,
                  },
                  output: `Cookie: a=1; leaf_session=${cookieSessionVal} ok`,
                  exitCode: 0,
                  status: 'done',
                },
              ];
              req.response = `Completed with Authorization: Bearer ${specialBearer}`;
            },
          });
        }

        db.raw.prepare(
          `UPDATE trace_annotations SET summary = ? WHERE id = 'ann-1'`,
        ).run(`Leaked header Authorization: Bearer ${shortBearer}`);
      },
    });
    t.after(stack.cleanup);

    const secrets = [
      shortBearer,
      specialBearer,
      leafHeaderToken,
      leafRootHeaderToken,
      cookieSessionVal,
      syntheticPat,
      envKeyVal,
    ];
    const assertNoRawSecrets = (raw: string, label: string) => {
      for (const secret of secrets) {
        assert.equal(raw.includes(secret), false, `${label} leaked raw secret: ${secret}`);
      }
      assert.ok(raw.includes('[REDACTED]'), `${label} must include [REDACTED] markers`);
    };

    // 1. Live /api/traces/overview redacts issue titles, actor names, and turn headers while preserving structure & shared delegatedActors
    const overviewRes = await fetch(`${stack.baseUrl}/api/traces/overview`);
    assert.equal(overviewRes.status, 200);
    const overviewRaw = await overviewRes.text();
    assertNoRawSecrets(overviewRaw, 'GET /api/traces/overview');
    const overviewJson = JSON.parse(overviewRaw) as {
      actors: Array<{ id: string; name: string }>;
      issues: Array<{ id: string; title: string; status: string }>;
      turns: Array<{ messageId: string; turnId: string; actorId: string; delegatedActors: Array<{ id: string; name: string }> }>;
    };
    assert.equal(overviewJson.issues[0]?.id, 'I1');
    assert.equal(overviewJson.issues[0]?.status, 'doing');
    assert.equal(overviewJson.issues[0]?.title, 'Debug Authorization: Bearer [REDACTED]');
    assert.equal(overviewJson.turns.length, 2);
    assert.ok(Array.isArray(overviewJson.turns[0]!.delegatedActors), 'turn 0 delegatedActors must remain an array');
    assert.ok(Array.isArray(overviewJson.turns[1]!.delegatedActors), 'turn 1 shared delegatedActors must not become [REDACTED_CIRCULAR]');

    // 2. Live /api/traces/turns/:id redacts manifest, steps, headers, and annotations while preserving IDs/tool names/status
    const turnRes = await fetch(`${stack.baseUrl}/api/traces/turns/msg-trace-0001`);
    assert.equal(turnRes.status, 200);
    const turnRaw = await turnRes.text();
    assertNoRawSecrets(turnRaw, 'GET /api/traces/turns/:id');
    const turnJson = JSON.parse(turnRaw) as TraceTurn;
    assert.equal(turnJson.messageId, 'msg-trace-0001');
    assert.equal(turnJson.turnId, 'turn-0001');
    assert.equal(turnJson.actorId, 'agent1');
    assert.equal(turnJson.manifest.version, 1);
    const toolStep = turnJson.manifest.requests[0]!.steps.find((s) => s.kind === 'tool');
    assert.equal(toolStep?.callId, 'call-redact-1');
    assert.equal(toolStep?.toolName, 'bash');
    assert.equal(toolStep?.exitCode, 0);
    assert.equal(toolStep?.status, 'done');
    assert.equal(turnJson.annotations[0]?.summary, 'Leaked header Authorization: Bearer [REDACTED]');

    // 3. Live /api/traces/actors/:id (both summary and full=1) and /api/traces/annotations redact secrets
    for (const route of [
      '/api/traces/actors/agent1',
      '/api/traces/actors/agent1?full=1',
      '/api/traces/annotations',
    ]) {
      const res = await fetch(`${stack.baseUrl}${route}`);
      assert.equal(res.status, 200, route);
      assertNoRawSecrets(await res.text(), `GET ${route}`);
    }

    // 4. Non-published /api/traces/export (json, html, atif) redacts secrets while keeping non-secret metadata intact
    const exportJsonRes = await fetch(`${stack.baseUrl}/api/traces/export?format=json&issueId=I1`);
    assert.equal(exportJsonRes.status, 200);
    const exportJsonRaw = await exportJsonRes.text();
    assertNoRawSecrets(exportJsonRaw, 'GET /api/traces/export?format=json (non-published)');
    const exportJson = JSON.parse(exportJsonRaw) as { turns: TraceTurn[] };
    assert.equal(exportJson.turns.length, 2);
    assert.ok(exportJson.turns[0]!.manifest.requests[0]!.systemPrompt!.includes('keep-marker'));

    const exportHtmlRes = await fetch(`${stack.baseUrl}/api/traces/export?format=html&issueId=I1`);
    assert.equal(exportHtmlRes.status, 200);
    const exportHtmlRaw = await exportHtmlRes.text();
    assertNoRawSecrets(exportHtmlRaw, 'GET /api/traces/export?format=html (non-published)');
    const htmlMatch = /const INITIAL=(\{[\s\S]*?\});let overview/.exec(exportHtmlRaw);
    assert.ok(htmlMatch?.[1]);
    const htmlInitial = JSON.parse(htmlMatch[1]) as { overview: TraceOverview; turns: TraceTurn[] };
    assert.equal(htmlInitial.overview.issues[0]?.title, 'Debug Authorization: Bearer [REDACTED]');
    assert.equal(htmlInitial.turns.length, 2);

    const exportAtifRes = await fetch(`${stack.baseUrl}/api/traces/export?format=atif&issueId=I1`);
    assert.equal(exportAtifRes.status, 200);
    const exportAtifRaw = await exportAtifRes.text();
    assertNoRawSecrets(exportAtifRaw, 'GET /api/traces/export?format=atif (non-published)');
    const exportAtif = JSON.parse(exportAtifRaw) as {
      schema_version: string;
      steps: Array<{ tool_calls: Array<{ tool_call_id: string; function_name: string }> }>;
    };
    assert.equal(exportAtif.schema_version, 'ATIF-v1.8');
    assert.equal(exportAtif.steps.length, 2);
    assert.equal(exportAtif.steps[0]!.tool_calls[0]!.function_name, 'bash');

    // 5. Published export also redacts all secrets AND strips <world> / memory blocks
    const pubRes = await fetch(`${stack.baseUrl}/api/traces/export?format=json&issueId=I1&profile=published`);
    assert.equal(pubRes.status, 200);
    const pubRaw = await pubRes.text();
    assertNoRawSecrets(pubRaw, 'GET /api/traces/export?format=json&profile=published');
  });

  it('renders accurate non-double-counted CLI resume inheritedSizes and scopes multi-request detail cards/steps in /traces', async (t) => {
    const baseTs = 1_760_600_000_000;
    const memoryBlock = `<memory>\n${'m'.repeat(4000)}\n</memory>`;
    const fullSystemPrompt = `System rules header.\n\n${memoryBlock}\n\nSystem rules footer with end.`;
    const pureSystemPrompt = fullSystemPrompt.replace(memoryBlock, '');
    const expectedSystemTokens = estimateTokens(pureSystemPrompt);
    const expectedMemoryTokens = estimateTokens(memoryBlock);
    const expectedInheritedTokens = expectedSystemTokens + expectedMemoryTokens;
    assert.equal(fullSystemPrompt.length, 4072);
    assert.equal(memoryBlock.length, 4019);
    assert.equal(pureSystemPrompt.length, 53);

    const stack = await startGatewayStack({
      prefix: 'leaf-traces-resume-multi-',
      seed(db, paths) {
        db.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`,
        ).run(baseTs);

        // 1. CLI Anchor Turn 1 (4,072-char systemPrompt containing 4,019-char <memory>)
        const anchorManifest: TurnContextManifest = {
          version: 1,
          requests: [{
            mode: 'cli',
            kind: 'main',
            model: 'cli-test',
            at: baseTs + 100,
            systemPrompt: fullSystemPrompt,
            memories: {
              block: memoryBlock,
              included: [{ id: 'note1', scope: 'global', topic: 'rules', chars: memoryBlock.length, sourceIds: [], content: memoryBlock }],
              excluded: [],
            },
            compactHandoff: null,
            worldSnapshot: null,
            embeds: [],
            historyAndTools: { messages: [{ role: 'user', content: 'turn 1 trigger' }] },
            steps: [],
            response: 'anchor ok',
            sizes: {
              system: { chars: pureSystemPrompt.length, estimatedTokens: expectedSystemTokens },
              memory: { chars: memoryBlock.length, estimatedTokens: expectedMemoryTokens },
              handoff: { chars: 0, estimatedTokens: 0 },
              world: { chars: 0, estimatedTokens: 0 },
              embed: { chars: 0, estimatedTokens: 0 },
              history: { chars: 14, estimatedTokens: 4 },
            },
          }],
        };
        const anchorSha = writeTraceBlobAtomic(paths.tracesDir, Buffer.from(JSON.stringify(anchorManifest), 'utf8')).sha256;
        db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
           VALUES ('msg-cli-anchor', 'agent1', 'turn-cli-1', 'assistant', 'assistant', 'anchor', ?, ?)`,
        ).run(baseTs + 100, JSON.stringify({
          externalSessionId: 'sess-cli-1',
          contextManifestCasSha256: anchorSha,
          contextSummary: { mode: 'cli', model: 'cli-test', requestCount: 1, hasHandoff: false, issueIds: [], actorName: 'Master', parentId: null },
          contextSizes: anchorManifest.requests[0]!.sizes,
        }));
        db.raw.prepare(`INSERT INTO trace_context_refs (message_id, sha256) VALUES ('msg-cli-anchor', ?)`).run(anchorSha);

        // 2. CLI Resume Turn 2 (inherits prefix from msg-cli-anchor via attachInheritedPrefix)
        const resumeManifest: TurnContextManifest = {
          version: 1,
          requests: [{
            mode: 'cli',
            kind: 'resume',
            model: 'cli-test',
            at: baseTs + 200,
            systemPrompt: null,
            memories: { block: null, included: [], excluded: [] },
            compactHandoff: null,
            worldSnapshot: null,
            embeds: [],
            historyAndTools: { messages: [{ role: 'user', content: 'turn 2 delta' }] },
            steps: [],
            response: 'resume ok',
            sizes: {
              system: { chars: 0, estimatedTokens: 0 },
              memory: { chars: 0, estimatedTokens: 0 },
              handoff: { chars: 0, estimatedTokens: 0 },
              world: { chars: 0, estimatedTokens: 0 },
              embed: { chars: 0, estimatedTokens: 0 },
              history: { chars: 12, estimatedTokens: 3 },
            },
          }],
        };
        const resumeSha = writeTraceBlobAtomic(paths.tracesDir, Buffer.from(JSON.stringify(resumeManifest), 'utf8')).sha256;
        db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
           VALUES ('msg-cli-resume', 'agent1', 'turn-cli-2', 'assistant', 'assistant', 'resume', ?, ?)`,
        ).run(baseTs + 200, JSON.stringify({
          externalSessionId: 'sess-cli-1',
          contextManifestCasSha256: resumeSha,
          contextSummary: { mode: 'cli', model: 'cli-test', requestCount: 1, hasHandoff: false, issueIds: [], actorName: 'Master', parentId: null },
          contextSizes: resumeManifest.requests[0]!.sizes,
        }));
        db.raw.prepare(`INSERT INTO trace_context_refs (message_id, sha256) VALUES ('msg-cli-resume', ?)`).run(resumeSha);

        // 3. Multi-request turn (2 requests in one manifest)
        const multiManifest: TurnContextManifest = {
          version: 1,
          requests: [
            {
              mode: 'api', kind: 'compact', model: 'gpt-test', at: baseTs + 300,
              systemPrompt: 'sys-req-1', memories: { block: null, included: [], excluded: [] },
              compactHandoff: null, worldSnapshot: null, embeds: [],
              historyAndTools: { messages: [{ role: 'user', content: 'first-request-marker' }] },
              steps: [{ kind: 'tool', callId: 'c1', toolName: 'tool_one', input: {}, output: 'out1', status: 'done' }],
              response: 'RESP_ONE_MARKER',
              sizes: {
                system: { chars: 100, estimatedTokens: 25 }, memory: { chars: 0, estimatedTokens: 0 },
                handoff: { chars: 0, estimatedTokens: 0 }, world: { chars: 0, estimatedTokens: 0 },
                embed: { chars: 0, estimatedTokens: 0 }, history: { chars: 200, estimatedTokens: 50 },
              },
            },
            {
              mode: 'api', kind: 'main', model: 'gpt-test', at: baseTs + 350,
              systemPrompt: 'sys-req-2', memories: { block: null, included: [], excluded: [] },
              compactHandoff: null, worldSnapshot: null, embeds: [],
              historyAndTools: { messages: [{ role: 'user', content: 'second-request-marker' }] },
              steps: [{ kind: 'tool', callId: 'c2', toolName: 'tool_two', input: {}, output: 'out2', status: 'done' }],
              response: 'RESP_TWO_MARKER',
              sizes: {
                system: { chars: 100, estimatedTokens: 25 }, memory: { chars: 0, estimatedTokens: 0 },
                handoff: { chars: 0, estimatedTokens: 0 }, world: { chars: 0, estimatedTokens: 0 },
                embed: { chars: 0, estimatedTokens: 0 }, history: { chars: 500, estimatedTokens: 125 },
              },
            },
          ],
        };
        const multiSha = writeTraceBlobAtomic(paths.tracesDir, Buffer.from(JSON.stringify(multiManifest), 'utf8')).sha256;
        db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
           VALUES ('msg-multi-req', 'agent1', 'turn-multi-req', 'assistant', 'assistant', 'multi', ?, ?)`,
        ).run(baseTs + 350, JSON.stringify({
          contextManifestCasSha256: multiSha,
          contextSummary: { mode: 'api', model: 'gpt-test', requestCount: 2, hasHandoff: false, issueIds: [], actorName: 'Master', parentId: null },
          contextSizes: {
            system: { chars: 200, estimatedTokens: 50 }, memory: { chars: 0, estimatedTokens: 0 },
            handoff: { chars: 0, estimatedTokens: 0 }, world: { chars: 0, estimatedTokens: 0 },
            embed: { chars: 0, estimatedTokens: 0 }, history: { chars: 700, estimatedTokens: 175 },
          },
        }));
        db.raw.prepare(`INSERT INTO trace_context_refs (message_id, sha256) VALUES ('msg-multi-req', ?)`).run(multiSha);
      },
    });
    t.after(stack.cleanup);

    // 1. /api/traces/turns/msg-cli-resume returns exact non-double-counted inheritedSizes
    const resumeRes = await fetch(`${stack.baseUrl}/api/traces/turns/msg-cli-resume`);
    assert.equal(resumeRes.status, 200);
    const resumeTurn = await resumeRes.json() as TraceTurn;
    assert.deepEqual(resumeTurn.manifest.requests[0]!.inheritedSizes, {
      system: { chars: pureSystemPrompt.length, estimatedTokens: expectedSystemTokens },
      memory: { chars: memoryBlock.length, estimatedTokens: expectedMemoryTokens },
    });

    // 2. /traces UI renders 1019 inherited tokens (NOT 2023) on CLI resume AND scopes multi-request cards/steps
    const liveHtml = await (await fetch(`${stack.baseUrl}/traces`)).text();
    const vmRun = runTracesScriptInVm(liveHtml, {
      origin: stack.baseUrl,
      href: `${stack.baseUrl}/traces`,
      fetchImpl: async (rawUrl: string | URL) => {
        const resp = await fetch(new URL(String(rawUrl), stack.baseUrl));
        const body = await resp.text();
        return { ok: resp.ok, status: resp.status, text: async () => body, json: async () => JSON.parse(body) };
      },
    });
    await waitForCondition(() => vmRun.byId.get('detail')!.innerHTML.includes('RESP_TWO_MARKER'));

    // The total includes both requests in the timeline.
    const allDetail = vmRun.byId.get('detail')!.innerHTML;
    assert.match(allDetail, /本轮 2 次请求共新增 900 字符 · 225 tokens（含前文共 2 轮未压缩上下文）/);
    assert.ok(allDetail.includes('RESP_ONE_MARKER') && allDetail.includes('RESP_TWO_MARKER'));
    assert.match(allDetail, /first-request-marker[\s\S]*tool_one[\s\S]*out1[\s\S]*RESP_ONE_MARKER[\s\S]*second-request-marker[\s\S]*tool_two[\s\S]*out2[\s\S]*RESP_TWO_MARKER/);
    assert.equal(allDetail.match(/data-flow-output/g)?.length, 1);

    // Clicking "请求 2" scopes BOTH waterline and request cards to request 2 only
    const req2Btn = vmRun.byId.get('detail')!.querySelectorAll('button[data-req]').find((b) => b.dataset.req === '1');
    assert.ok(req2Btn);
    req2Btn!.click();
    await vmRun.flush();
    const req2Detail = vmRun.byId.get('detail')!.innerHTML;
    assert.match(req2Detail, /请求 2 新增 600 字符 · 150 tokens/);
    assert.ok(req2Detail.includes('RESP_TWO_MARKER'));
    assert.equal(req2Detail.includes('RESP_ONE_MARKER'), false);

    // Selecting msg-cli-resume shows 1019 inherited prefix tokens (53 chars / 14 tok + 4019 chars / 1005 tok)
    const resumeBtn = vmRun.getTurnNodes().find((n) => n.dataset.id === 'msg-cli-resume');
    assert.ok(resumeBtn);
    resumeBtn!.click();
    await waitForCondition(() => vmRun.byId.get('detail')!.innerHTML.includes('另沿用会话首轮前缀'));
    const resumeDetail = vmRun.byId.get('detail')!.innerHTML;
    assert.match(resumeDetail, /data-flow-input[\s\S]*System rules header[\s\S]*turn 1 trigger[\s\S]*anchor ok[\s\S]*turn 2 delta[\s\S]*data-flow-output[\s\S]*resume ok/);
    assert.equal(resumeDetail.match(/System rules header/g)?.length, 1);

    const exported = await (await fetch(stack.baseUrl + '/api/traces/export?format=html')).text();
    const offline = runTracesScriptInVm(exported, {
      protocol: 'file:', search: '?messageId=msg-cli-resume',
      fetchImpl: async () => { throw new Error('offline history must not fetch'); },
    });
    await offline.flush();
    assert.match(offline.byId.get('detail')!.innerHTML, /turn 1 trigger[\s\S]*anchor ok[\s\S]*turn 2 delta/);
    assert.ok(resumeDetail.includes(`沿用首轮 53 字符 · ${expectedSystemTokens} tokens`));
    assert.ok(resumeDetail.includes(`沿用首轮 4019 字符 · ${expectedMemoryTokens} tokens`));
    assert.ok(resumeDetail.includes(`另沿用会话首轮前缀 ${expectedInheritedTokens} tokens`));
  });

  it('normalizes duplicate turn: prefixes and live: keys while keeping the actor sidebar intact for settled, older, and in-flight turns', async (t) => {
    const baseTs = 1_769_000_000_000;
    const settledTurnId = 'turn:runner-2:1537133-7d85c549:s254:1798682402457';
    const olderTurnId = 'turn:runner-2:1537133-7d85c549:s120:1798682000000';
    const stack = await startGatewayStack({
      prefix: 'leaf-traces-turn-prefix-',
      seed(db, paths) {
        db.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`,
        ).run(baseTs);
        for (const [idx, customTurnId] of [
          [1, olderTurnId],
          [2, settledTurnId],
          [3, 'turn:runner-2:1537133-7d85c549:s255:1798682409999'],
        ] as const) {
          const s = seedTracedTurn(db, paths.tracesDir, {
            index: idx,
            actorId: 'agent1',
            actorName: 'Master',
            issueId: null,
            hasHandoff: false,
            withAnnotation: false,
            createdAt: baseTs + idx * 1000,
          });
          db.raw.prepare(`UPDATE messages_meta SET turn_id = ? WHERE id = ?`).run(customTurnId, s.msgId);
        }
      },
    });
    t.after(stack.cleanup);

    // 1. Backend API normalizes duplicate turn: prefixes and ignores synthetic live: filters
    const dupTurnOverview = await (await fetch(
      `${stack.baseUrl}/api/traces/overview?actor=agent1&turn=${encodeURIComponent(`turn:${settledTurnId}`)}`,
    )).json() as { turns: Array<{ messageId: string; turnId: string }> };
    assert.equal(dupTurnOverview.turns.length, 1);
    assert.equal(dupTurnOverview.turns[0]!.turnId, settledTurnId);

    const liveFilterOverview = await (await fetch(
      `${stack.baseUrl}/api/traces/overview?actor=agent1&turn=${encodeURIComponent('live:1:1798682402457')}`,
    )).json() as { turns: Array<{ messageId: string; turnId: string }> };
    assert.equal(liveFilterOverview.turns.length, 3);

    const dupTurnDirect = await fetch(
      `${stack.baseUrl}/api/traces/turns/${encodeURIComponent(`turn:${settledTurnId}`)}`,
    );
    assert.equal(dupTurnDirect.status, 200);
    const dupTurnJson = (await dupTurnDirect.json()) as TraceTurn;
    assert.equal(dupTurnJson.turnId, settledTurnId);
    assert.equal(dupTurnJson.messageId, 'msg-trace-0002');

    const liveHtml = await (await fetch(`${stack.baseUrl}/traces`)).text();
    const makeFetch = (requested: string[], overrideOverview?: (u: URL) => Promise<unknown> | null) => async (rawUrl: string | URL) => {
      const fullUrl = new URL(String(rawUrl), stack.baseUrl);
      requested.push(fullUrl.pathname + fullUrl.search);
      const custom = overrideOverview ? await overrideOverview(fullUrl) : null;
      if (custom) {
        const body = JSON.stringify(custom);
        return { ok: true, status: 200, text: async () => body, json: async () => custom };
      }
      const resp = await fetch(fullUrl);
      const body = await resp.text();
      return { ok: resp.ok, status: resp.status, text: async () => body, json: async () => JSON.parse(body) };
    };

    // 2. Settled turn opened with double turn:turn: prefix keeps full actor timeline in sidebar & selects target
    const settledReqs: string[] = [];
    const settledVm = runTracesScriptInVm(liveHtml, {
      origin: stack.baseUrl,
      search: `?actor=agent1&turn=${encodeURIComponent(`turn:${settledTurnId}`)}`,
      fetchImpl: makeFetch(settledReqs),
    });
    await waitForCondition(() => settledVm.byId.get('detail')!.innerHTML.includes('SYSTEM_PROMPT_2'));
    assert.equal(settledVm.getTurnNodes().length, 3, 'actor sidebar must keep all settled turns');
    assert.equal(settledVm.byId.get('turnMeta')!.textContent, '3');
    assert.ok(
      settledReqs.some((u) => u === '/api/traces/overview?actorId=agent1'),
      `sidebar overview must not filter by turnId, got: ${JSON.stringify(settledReqs)}`,
    );

    // 3. In-flight / unsettled turn keeps full actor timeline in sidebar and shows exact Chinese notice in #detail
    const inflightReqs: string[] = [];
    const inflightVm = runTracesScriptInVm(liveHtml, {
      origin: stack.baseUrl,
      search: `?actor=agent1&turn=${encodeURIComponent('turn:turn:runner-2:1537133-7d85c549:s999:1798682999999')}`,
      fetchImpl: makeFetch(inflightReqs),
    });
    await waitForCondition(() => inflightVm.byId.get('detail')!.innerHTML.includes('该回合正在运行或尚未落库，左侧已展示最近已落库的回合轨迹'));
    assert.equal(inflightVm.getTurnNodes().length, 3, 'in-flight turn must not wipe out settled turns in sidebar');
    assert.equal(inflightVm.byId.get('turnMeta')!.textContent, '3');
    assert.ok(
      inflightReqs.some((u) => u.includes('/api/traces/overview?') && u.includes('turnId=turn%3Arunner-2%3A1537133-7d85c549%3As999%3A1798682999999') && u.includes('limit=1')),
      `expected fallback anchor lookup with normalized single turn: prefix, got: ${JSON.stringify(inflightReqs)}`,
    );
    // Clicking a settled turn clears the notice and loads its detail
    inflightVm.getTurnNodes()[0]!.click();
    await waitForCondition(() => inflightVm.byId.get('detail')!.innerHTML.includes('SYSTEM_PROMPT_3'));
    assert.equal(inflightVm.byId.get('detail')!.innerHTML.includes('该回合正在运行或尚未落库'), false);

    // 4. Older settled turn beyond page 1 is fetched via selectAnchor, prepended to sidebar, and selected
    const olderReqs: string[] = [];
    const olderVm = runTracesScriptInVm(liveHtml, {
      origin: stack.baseUrl,
      search: `?actor=agent1&turn=${encodeURIComponent(`turn:${olderTurnId}`)}`,
      fetchImpl: makeFetch(olderReqs, async (u) => {
        if (u.pathname === '/api/traces/overview' && !u.searchParams.has('turnId')) {
          const resp = await fetch(`${stack.baseUrl}/api/traces/overview?actorId=agent1&limit=2`);
          return resp.json();
        }
        return null;
      }),
    });
    await waitForCondition(() => olderVm.byId.get('detail')!.innerHTML.includes('SYSTEM_PROMPT_1'));
    assert.equal(olderVm.getTurnNodes().length, 3, 'older anchor turn should prepend alongside page 1 turns');
    assert.equal(olderVm.getTurnNodes()[0]!.dataset.id, 'msg-trace-0001');
    assert.ok(olderVm.getTurnNodes()[0]!.classList.contains('active'));
    assert.match(olderVm.byId.get('turns')!.innerHTML, /data-id="msg-trace-0001" aria-current="true">[\s\S]*当前查看/);
    olderVm.getTurnNodes()[1]!.click();
    await waitForCondition(() => olderVm.byId.get('detail')!.innerHTML.includes('SYSTEM_PROMPT_3'));
    assert.doesNotMatch(olderVm.byId.get('turns')!.innerHTML, /当前查看/);

    // 5. Synthetic live: turn query param is ignored and auto-selects latest settled turn
    const liveKeyVm = runTracesScriptInVm(liveHtml, {
      origin: stack.baseUrl,
      search: `?actor=agent1&turn=${encodeURIComponent('live:1:1798682402457')}`,
      fetchImpl: makeFetch([]),
    });
    await waitForCondition(() => liveKeyVm.byId.get('detail')!.innerHTML.includes('SYSTEM_PROMPT_3'));
    assert.equal(liveKeyVm.getTurnNodes().length, 3);
  });

  it('serves HTTP 200 with a bounded placeholder when a single tool output blob exceeds 32 MiB', async (t) => {
    const baseTs = 1_798_700_000_000;
    const oversizedBytes = 33 * 1024 * 1024;
    let oversizedSha = '';
    const stack = await startGatewayStack({
      prefix: 'leaf-traces-oversized-blob-',
      seed(db, paths) {
        db.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`,
        ).run(baseTs);
        const hugeBlob = writeTraceBlobAtomic(paths.tracesDir, Buffer.alloc(oversizedBytes, 0x42));
        oversizedSha = hugeBlob.sha256;
        const smallBlob = writeTraceBlobAtomic(paths.tracesDir, Buffer.from('normal-step-output', 'utf8'));
        const sizes: ContextSizes = {
          system: { chars: 16, estimatedTokens: 4 },
          memory: { chars: 0, estimatedTokens: 0 },
          handoff: { chars: 0, estimatedTokens: 0 },
          world: { chars: 0, estimatedTokens: 0 },
          embed: { chars: 0, estimatedTokens: 0 },
          history: { chars: 24, estimatedTokens: 6 },
        };
        const manifest: TurnContextManifest = {
          version: 1,
          requests: [{
            mode: 'api',
            kind: 'main',
            model: 'test-model',
            at: baseTs,
            systemPrompt: 'SYSTEM_PROMPT_OVERSIZED_TEST',
            memories: { block: null, included: [], excluded: [] },
            compactHandoff: null,
            worldSnapshot: null,
            embeds: [],
            historyAndTools: { messages: [{ role: 'user', content: 'dump huge output' }] },
            steps: [
              { kind: 'tool', toolName: 'bash', input: 'cat huge.bin', output: `${TRACE_TEXT_REF}${hugeBlob.sha256}` },
              { kind: 'tool', toolName: 'bash', input: 'echo ok', output: `${TRACE_TEXT_REF}${smallBlob.sha256}` },
            ],
            response: 'DONE_WITH_OVERSIZED_STEP',
            sizes,
          }],
        };
        const manifestBlob = writeTraceBlobAtomic(paths.tracesDir, Buffer.from(JSON.stringify(manifest), 'utf8'));
        db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
           VALUES ('msg-oversized-1', 'agent1', 'turn-oversized-http', 'assistant', 'assistant', 'done', ?, ?)`,
        ).run(
          baseTs,
          JSON.stringify({
            contextManifestCasSha256: manifestBlob.sha256,
            contextSummary: { mode: 'api', model: 'test-model', requestCount: 1, hasHandoff: false, issueIds: [], actorName: 'Master', parentId: null, sizes },
          }),
        );
        const insRef = db.raw.prepare('INSERT INTO trace_context_refs (message_id, sha256) VALUES (?, ?)');
        insRef.run('msg-oversized-1', manifestBlob.sha256);
        insRef.run('msg-oversized-1', hugeBlob.sha256);
        insRef.run('msg-oversized-1', smallBlob.sha256);
      },
    });
    t.after(stack.cleanup);

    const turnRes = await fetch(`${stack.baseUrl}/api/traces/turns/msg-oversized-1`);
    assert.equal(turnRes.status, 200);
    const turn = (await turnRes.json()) as TraceTurn;
    const req = turn.manifest.requests[0]!;
    assert.equal(req.systemPrompt, 'SYSTEM_PROMPT_OVERSIZED_TEST');
    assert.equal(req.response, 'DONE_WITH_OVERSIZED_STEP');
    const degradedOut = String(req.steps[0]?.output ?? '');
    assert.match(degradedOut, /^\[Trace blob omitted:/);
    assert.ok(degradedOut.includes(String(oversizedBytes)));
    assert.ok(degradedOut.includes(oversizedSha));
    assert.equal(req.steps[1]?.output, 'normal-step-output');

    const actorRes = await fetch(`${stack.baseUrl}/api/traces/actors/agent1?full=1`);
    assert.equal(actorRes.status, 200);
    const actorPayload = (await actorRes.json()) as { turns: TraceTurn[] };
    assert.equal(actorPayload.turns.length, 1);
    assert.equal(String(actorPayload.turns[0]!.manifest.requests[0]!.steps[1]?.output), 'normal-step-output');
  });

  it('lazy-loads previous turn in /traces world tab and renders escaped line-by-line diffs with collapsed hunks online and offline', async (t) => {
    const baseTs = 1_798_800_000_000;
    const sharedLines = Array.from({ length: 12 }, (_, idx) => `shared-context-line-${String(idx + 1).padStart(2, '0')}`).join('\n');
    const stack = await startGatewayStack({
      prefix: 'leaf-traces-world-diff-',
      seed(db, paths) {
        db.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`,
        ).run(baseTs);

        seedTracedTurn(db, paths.tracesDir, {
          index: 1,
          actorId: 'agent1',
          actorName: 'Master',
          issueId: null,
          hasHandoff: false,
          withAnnotation: false,
          createdAt: baseTs + 1000,
          configureRequest(req) {
            req.systemPrompt = `SYS_HEADER\n${sharedLines}\nSYS_RULE_OLD`;
            req.memories.block = 'MEM_KEEP\nMEM_OLD_RULE';
            req.worldSnapshot = '<world>WORLD_SNAPSHOT_1</world>';
            req.compactHandoff = null;
            req.embeds = [{
              id: 'note-1',
              kind: 'note',
              original: '![[note-1]]',
              expanded: 'EMBED_BEFORE_LINE',
              stats: {
                references: [], expandedCount: 1, truncatedCount: 0, skippedBudgetCount: 0,
                deduplicatedCount: 0, expiredToolCount: 0, totalExpandedBytes: 17,
              },
            }];
            req.sizes.world = { chars: req.worldSnapshot.length, estimatedTokens: 8 };
          },
        });

        seedTracedTurn(db, paths.tracesDir, {
          index: 2,
          actorId: 'agent1',
          actorName: 'Master',
          issueId: null,
          hasHandoff: true,
          withAnnotation: false,
          createdAt: baseTs + 2000,
          configureRequest(req) {
            req.systemPrompt = `SYS_HEADER\n${sharedLines}\nSYS_RULE_NEW`;
            req.memories.block = 'MEM_KEEP\nMEM_NEW_RULE';
            req.worldSnapshot = '<world>WORLD_SNAPSHOT_2</world>';
            req.compactHandoff = 'HANDOFF_LINE_1\n<img src=x onerror=alert(1)>';
            req.embeds = [{
              id: 'note-1',
              kind: 'note',
              original: '![[note-1]]',
              expanded: 'EMBED_AFTER_LINE',
              stats: {
                references: [], expandedCount: 1, truncatedCount: 0, skippedBudgetCount: 0,
                deduplicatedCount: 0, expiredToolCount: 0, totalExpandedBytes: 16,
              },
            }];
            req.sizes.world = { chars: req.worldSnapshot.length, estimatedTokens: 8 };
          },
        });
      },
    });
    t.after(stack.cleanup);

    // 1. Live /traces lazy-loads previous turn detail when switching to the world tab
    const liveHtml = await (await fetch(`${stack.baseUrl}/traces`)).text();
    assert.doesNotMatch(liveHtml, /border-left\s*:\s*[2-9]\d*px/i, 'diff styles must not use thick border-left');
    assert.ok(contrastRatio('#114a35', '#e3f3ea') >= 4.5, 'light diff-add contrast must be >=4.5:1');
    assert.ok(contrastRatio('#7d2318', '#fbe8e4') >= 4.5, 'light diff-del contrast must be >=4.5:1');
    assert.ok(contrastRatio('#a9e5cd', '#1d352d') >= 4.5, 'dark diff-add contrast must be >=4.5:1');
    assert.ok(contrastRatio('#f6b8ac', '#3e2420') >= 4.5, 'dark diff-del contrast must be >=4.5:1');

    const requestedUrls: string[] = [];
    const liveVm = runTracesScriptInVm(liveHtml, {
      origin: stack.baseUrl,
      href: `${stack.baseUrl}/traces`,
      fetchImpl: async (rawUrl: string | URL) => {
        const fullUrl = new URL(String(rawUrl), stack.baseUrl);
        requestedUrls.push(fullUrl.pathname + fullUrl.search);
        const resp = await fetch(fullUrl);
        const body = await resp.text();
        return { ok: resp.ok, status: resp.status, text: async () => body, json: async () => JSON.parse(body) };
      },
    });

    await waitForCondition(() => liveVm.byId.get('detail')!.innerHTML.includes('WORLD_SNAPSHOT_2'));
    assert.equal(
      requestedUrls.some((u) => u.includes('/api/traces/turns/msg-trace-0001')),
      false,
      'previous turn must stay lazy until world tab is opened',
    );

    const worldTab = liveVm.byId.get('detail')!.querySelectorAll('button[data-tab]').find((tab) => tab.dataset.tab === 'world');
    assert.ok(worldTab);
    worldTab!.click();
    await waitForCondition(() => liveVm.byId.get('detail')!.innerHTML.includes('WORLD_SNAPSHOT_1'));

    assert.equal(
      requestedUrls.filter((u) => u === '/api/traces/turns/msg-trace-0001').length,
      1,
      'clicking world tab must lazy-load previous turn detail exactly once',
    );
    const liveDiffHtml = liveVm.byId.get('detail')!.innerHTML;
    assert.ok(liveDiffHtml.includes('data-compare-card'));
    assert.ok(liveDiffHtml.includes('31 → 31 字符 (0)') && liveDiffHtml.includes('内容已变'), 'equal-length world change must be flagged');
    assert.ok(liveDiffHtml.includes('<div class="diff-line diff-del"><i>-</i><span>&lt;world&gt;WORLD_SNAPSHOT_1&lt;/world&gt;</span></div>'));
    assert.ok(liveDiffHtml.includes('<div class="diff-line diff-add"><i>+</i><span>&lt;world&gt;WORLD_SNAPSHOT_2&lt;/world&gt;</span></div>'));
    assert.ok(liveDiffHtml.includes('data-diff-layer="handoff"') && liveDiffHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.equal(liveDiffHtml.includes('<img src=x onerror=alert(1)>'), false, 'diff lines must be HTML-escaped');
    assert.ok(liveDiffHtml.includes('data-diff-layer="memory"') && liveDiffHtml.includes('MEM_OLD_RULE') && liveDiffHtml.includes('MEM_NEW_RULE'));
    assert.ok(liveDiffHtml.includes('data-diff-layer="system"') && liveDiffHtml.includes('SYS_RULE_OLD') && liveDiffHtml.includes('SYS_RULE_NEW'));
    assert.ok(liveDiffHtml.includes('diff-hunk') && liveDiffHtml.includes('折叠 11 行未变内容'), 'unchanged context lines must collapse into a hunk');
    assert.ok(liveDiffHtml.includes('data-diff-layer="embed"') && liveDiffHtml.includes('EMBED_BEFORE_LINE') && liveDiffHtml.includes('EMBED_AFTER_LINE'));

    // Switching away and back to world tab must reuse detailCache with zero additional fetches
    const allTab = liveVm.byId.get('detail')!.querySelectorAll('button[data-tab]').find((tab) => tab.dataset.tab === 'all');
    allTab!.click();
    await liveVm.flush();
    const worldTabAgain = liveVm.byId.get('detail')!.querySelectorAll('button[data-tab]').find((tab) => tab.dataset.tab === 'world');
    worldTabAgain!.click();
    await liveVm.flush();
    assert.equal(requestedUrls.filter((u) => u === '/api/traces/turns/msg-trace-0001').length, 1);

    // 2. Offline exported HTML renders the same textual diff from INITIAL with 0 fetch() calls
    const offlineHtml = await (await fetch(`${stack.baseUrl}/api/traces/export?format=html`)).text();
    let offlineFetches = 0;
    const offlineVm = runTracesScriptInVm(offlineHtml, {
      fetchImpl: async () => {
        offlineFetches += 1;
        throw new Error('offline export must never fetch');
      },
    });
    await offlineVm.flush();
    const offlineWorldTab = offlineVm.byId.get('detail')!.querySelectorAll('button[data-tab]').find((tab) => tab.dataset.tab === 'world');
    assert.ok(offlineWorldTab);
    offlineWorldTab!.click();
    await offlineVm.flush();
    assert.equal(offlineFetches, 0);
    const offlineDiffHtml = offlineVm.byId.get('detail')!.innerHTML;
    assert.ok(offlineDiffHtml.includes('&lt;world&gt;WORLD_SNAPSHOT_1&lt;/world&gt;'));
    assert.ok(offlineDiffHtml.includes('&lt;world&gt;WORLD_SNAPSHOT_2&lt;/world&gt;'));
    assert.ok(offlineDiffHtml.includes('折叠 11 行未变内容'));
    assert.ok(offlineDiffHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
  });
});

describe('owner timeline from native session files and sealed manifests', () => {
  it('keeps private filtered offline HTML session refs once across visible turns', async t => {
    const stack = await startGatewayStack({ prefix: 'leaf-native-private-export-' });
    t.after(stack.cleanup);
    const f = await seedTranscriptSession(stack, 'agy', true);
    const exported = await (await fetch(
      stack.baseUrl + '/api/traces/export?format=html&actor=' + encodeURIComponent(f.actorId) + '&issue=' + encodeURIComponent(f.active),
    )).text();
    assert.match(exported, /"offlineOnly":true/);
    assert.equal((exported.match(/"sessionHistory"/g) || []).length, 0, 'private export must not duplicate prior manifests per turn');
    let offlineFetches = 0;
    const view = runTracesScriptInVm(exported, {
      fetchImpl: async () => {
        offlineFetches += 1;
        throw new Error('private HTML export must not fetch');
      },
    });
    await waitForCondition(() => view.byId.get('detail')!.innerHTML.includes('data-flow-input'));
    const panel = view.byId.get('detail')!;
    const input = panel.innerHTML.slice(panel.innerHTML.indexOf('data-flow-input'), panel.innerHTML.indexOf('data-flow-output'));
    for (let i = 0; i < 13; i += 1) {
      assert.ok(input.includes(f.tasks[i]!), 'private export must retain session request ' + (i + 1));
    }
    assert.equal(offlineFetches, 0);
    assert.equal(view.getTurnNodes().length, 6, 'hidden session rows stay out of the sidebar');
  });

  for (const provider of ['agy', 'codex', 'pi', 'claude', 'legacy'] as const) {
    it('keeps cross-issue history through the selected delivery for ' + provider, async t => {
      const stack = await startGatewayStack({ prefix: 'leaf-native-traces-' });
      t.after(stack.cleanup);
      const native = provider !== 'legacy';
      const f = await seedTranscriptSession(stack, native ? provider : 'agy', native);
      const url = stack.baseUrl + '/traces' + f.query;
      const html = await (await fetch(url)).text();
      const detail = await (await fetch(stack.baseUrl + '/api/traces/turns/inbox:' + f.seq + f.query)).json() as TraceTurn;
      assert.equal(detail.sessionHistory?.length, 12);
      assert.equal(detail.sessionIncomplete, undefined);
      assert.equal(detail.manifest.requests[0]!.inheritedFrom?.messageId, 'msg-' + f.sid + '-1');
      assert.equal(detail.deliveries?.[0]?.text, f.reply);
      assert.equal(JSON.stringify(detail).includes(f.tasks[13]!), false, 'later turn excluded from API');
      const view = runTracesScriptInVm(html, {
        origin: stack.baseUrl, href: url, search: f.query,
        fetchImpl: raw => fetch(new URL(String(raw), stack.baseUrl)),
      });
      const panel = view.byId.get('detail')!;
      await waitForCondition(() => panel.innerHTML.includes('data-flow-output'));
      const head = panel.innerHTML.indexOf('data-flow-input');
      const end = panel.innerHTML.indexOf('data-flow-output');
      assert.ok(head >= 0 && end > head);
      const input = panel.innerHTML.slice(head,end);
      assert.equal(input.includes(f.rawMarker), native, 'native system or message restored');
      const rounds = Array.from({ length: 13 }, (_, n) => String(n + 1));
      assert.deepEqual([...input.matchAll(/data-jump-round="(\d+)"/g)].map(m => m[1]), rounds);
      assert.deepEqual([...input.matchAll(/data-round="(\d+)"/g)].map(m => m[1]), rounds);
      assert.match(input, /第 13 轮（当前）/);
      assert.match(panel.innerHTML, /本轮新增 \d+ 字符 · \d+ tokens（含首轮与前文共 13 轮未压缩上下文）/);
      assert.match(panel.innerHTML, /title="cli·resume">续接会话<\/span><span>\d{4}-\d\d-\d\d \d\d:\d\d:\d\d<\/span>/);
      assert.equal(input.includes('外部 CLI 内置 system 与工具定义未写入会话 JSONL'), provider === 'pi' || provider === 'claude');
      assert.equal(input.includes('按落库会话还原 · 共 13 轮（早于原始 JSONL 归档）'), !native);
      assert.equal(input.includes('data-jump-native'), native);
      assert.ok(input.includes('compact-handoff'));
      assert.ok(input.includes('Review one workspace at a time'));
      assert.equal(input.includes('after-delivery-marker'), false, 'later tools excluded from selected input');
      assert.equal(input.includes(f.reply), false, 'the selected delivery is output');
      assert.ok(panel.innerHTML.slice(end).includes(f.reply));
      let position = -1;
      for (let i=0; i<13; i++) {
        const match = input.indexOf(f.tasks[i]!);
        assert.ok(match > position, 'ordered prior request ' + (i + 1));
        assert.equal(input.lastIndexOf(f.tasks[i]!),match,'no duplicate input');
        position = match;
        assert.ok(input.includes('END-OF-LOG-' + (i+1)), 'uncut tool output');
      }
      assert.equal(input.includes(f.tasks[13]!), false);
      assert.equal(panel.innerHTML.includes('data-native'), native);
      const exported = await (await fetch(stack.baseUrl + '/api/traces/export?format=html&profile=published&issue=' + f.active)).text();
      assert.equal(exported.includes(f.rawMarker), false, 'unscoped native records never enter published exports');
      assert.equal(exported.includes(f.tasks[1]!), false, 'sibling user input isolated');
    });
  }

  for (const provider of ['agy', 'codex', 'pi', 'claude'] as const) {
    it('recovers retained ' + provider + ' tools up to the legacy owner turn commit only', async t => {
      const stack = await startGatewayStack({ prefix: 'leaf-native-retained-' });
      t.after(stack.cleanup);
      const f = await seedTranscriptSession(stack, provider, false, true);
      const url = stack.baseUrl + '/api/traces/turns/inbox:' + f.seq + f.query;
      const detail = await (await fetch(url)).json() as TraceTurn;
      const snapshot = detail.manifest.requests.at(-1)?.harness;
      assert.ok(snapshot);
      assert.equal(snapshot.source, provider === 'agy' ? 'agy-full' : provider);
      assert.equal(snapshot.cutoff, detail.createdAt);
      assert.ok(snapshot.records.length > 40);
      const records = JSON.stringify(snapshot.records);
      assert.ok(records.includes(f.rawMarker));
      assert.ok(records.includes(f.tasks[12]!));
      assert.ok(records.includes('END-OF-LOG-13'), 'tools after request dispatch are retained');
      assert.ok(records.includes('完成第 13 组检查。'), 'the reply is retained');
      assert.equal(records.includes(f.tasks[13]!), false, 'future turns are excluded');
      const published = await (await fetch(stack.baseUrl + '/api/traces/export?format=json&profile=published&issue=' + f.active)).text();
      assert.equal(published.includes(f.rawMarker), false);
      assert.equal(published.includes(f.tasks[1]!), false);
      fs.unlinkSync(f.file);
      const fallback = await (await fetch(url)).json() as TraceTurn;
      assert.equal(fallback.manifest.requests.at(-1)?.harness, undefined, 'read-only lookup did not backfill the store');
      assert.equal(fallback.sessionHistory?.length, 12);
    });
  }

  it('recovers full session history and retained native JSONL for a compactedInTurn turn carrying only usageOwnerSessionId', async t => {
    const stack = await startGatewayStack({ prefix: 'leaf-native-compacted-turn-' });
    t.after(stack.cleanup);
    const f = await seedTranscriptSession(stack, 'agy', false, true);
    const targetMsgId = 'msg-' + f.sid + '-13';
    stack.db.raw.prepare(`UPDATE messages_meta SET meta=json_set(
      json_remove(meta,'$.agySessionId','$.externalSessionId','$.conversationId'),
      '$.compactedInTurn', json('true'),
      '$.usageOwnerSessionId', ?
    ) WHERE id=?`).run(f.sid, targetMsgId);

    const detail = await (await fetch(stack.baseUrl + '/api/traces/turns/inbox:' + f.seq + f.query)).json() as TraceTurn;
    assert.equal(detail.messageId, targetMsgId);
    assert.equal(detail.sessionHistory?.length, 12);
    assert.equal(detail.sessionIncomplete, undefined);
    assert.equal(detail.manifest.requests[0]!.inheritedFrom?.messageId, 'msg-' + f.sid + '-1');
    assert.ok(detail.manifest.requests[0]!.harness?.records?.length, 'retained native JSONL recovered via usageOwnerSessionId');

    const url = stack.baseUrl + '/traces' + f.query;
    const html = await (await fetch(url)).text();
    const view = runTracesScriptInVm(html, {
      origin: stack.baseUrl, href: url, search: f.query,
      fetchImpl: raw => fetch(new URL(String(raw), stack.baseUrl)),
    });
    const panel = view.byId.get('detail')!;
    await waitForCondition(() => panel.innerHTML.includes('data-flow-output'));
    const head = panel.innerHTML.indexOf('data-flow-input');
    const end = panel.innerHTML.indexOf('data-flow-output');
    assert.ok(head >= 0 && end > head);
    const input = panel.innerHTML.slice(head, end);
    assert.ok(input.includes(f.rawMarker), 'native system header must render inside unified Input');
    for (let i = 0; i < 13; i += 1) {
      assert.ok(input.includes(f.tasks[i]!), 'compacted turn must retain uncompressed round ' + (i + 1));
    }
    assert.equal(input.includes(f.tasks[13]!), false, 'later round after commit must be excluded');
    assert.ok(panel.innerHTML.includes('data-native'));
    const published = await (await fetch(stack.baseUrl + '/api/traces/export?format=html&profile=published&issue=' + f.active)).text();
    assert.equal(published.includes(f.rawMarker), false, 'published export must strip raw harness records');
  });

  it('counts one user message with text and images as a single round and detects request-only handoff', async t => {
    const stack = await startGatewayStack({ prefix: 'leaf-native-blocks-' });
    t.after(stack.cleanup);
    const f = await seedTranscriptSession(stack, 'claude', true);
    const messageId = 'msg-' + f.sid + '-1';
    const detail = await (await fetch(stack.baseUrl + '/api/traces/turns/' + messageId)).json() as TraceTurn;
    const request = detail.manifest.requests[0]!;
    const row = request.harness!.records.find(record => record.type === 'user')!;
    const message = row.message as { content: unknown[] };
    message.content.push({ type: 'image' }, { type: 'text', text: 'image caption' });
    assert.ok(request.compactHandoff);
    const blob = writeTraceBlobAtomic(stack.tracesDir, Buffer.from(JSON.stringify(detail.manifest)));
    stack.db.raw.prepare(`UPDATE messages_meta SET meta=json_set(meta, '$.contextManifestCasSha256', ?,
      '$.contextSummary.hasHandoff', json('false')) WHERE id=?`).run(blob.sha256, messageId);
    stack.db.raw.prepare('INSERT INTO trace_context_refs (message_id, sha256) VALUES (?, ?)').run(messageId, blob.sha256);
    const html = await (await fetch(stack.baseUrl + '/traces')).text();
    const view = runTracesScriptInVm(html, {
      origin: stack.baseUrl, search: '?turn=' + f.sid + '-1',
      fetchImpl: raw => fetch(new URL(String(raw), stack.baseUrl)),
    });
    const panel = view.byId.get('detail')!;
    await waitForCondition(() => panel.innerHTML.includes('data-flow-output'));
    assert.match(panel.innerHTML, /本轮请求 \d+ 字符 · \d+ tokens/);
    assert.match(panel.innerHTML, /新建会话/);
    assert.match(panel.innerHTML, /含压缩交接/);
    assert.match(panel.innerHTML, /第 1 轮[\s\S]*\[image\][\s\S]*image caption/);
    assert.doesNotMatch(panel.innerHTML, /data-jump-round|data-round="2"/);
  });

  it('renders native session JSONL from the cliHost request when the turn ends with a kind=steer request', async t => {
    const stack = await startGatewayStack({ prefix: 'leaf-native-steer-tail-' });
    t.after(stack.cleanup);
    const f = await seedTranscriptSession(stack, 'agy', true);
    const targetMsgId = 'msg-' + f.sid + '-13';
    const baseDetail = await (await fetch(stack.baseUrl + '/api/traces/turns/' + targetMsgId)).json() as TraceTurn;
    const baseReq = baseDetail.manifest.requests[0]!;
    assert.ok(baseReq.harness?.records?.length, 'seeded turn must carry harness records');

    // Replace round 13 manifest with a 2-request turn: [resume(with harness), steer(without harness)].
    const steerManifest: TurnContextManifest = {
      version: 1,
      requests: [
        baseReq,
        {
          mode: 'cli',
          kind: 'steer',
          model: baseReq.model,
          at: baseReq.at + 5_000,
          systemPrompt: null,
          memories: { block: null, included: [], excluded: [] },
          compactHandoff: null,
          worldSnapshot: null,
          embeds: [],
          historyAndTools: { messages: [{ role: 'user', content: '补充确认：请把最终摘要写清楚。' }] },
          steps: [],
          response: '收到，已完成补充确认。',
          sizes: baseReq.sizes,
        },
      ],
    };
    const manifestBlob = writeTraceBlobAtomic(stack.tracesDir, Buffer.from(JSON.stringify(steerManifest), 'utf8'));
    stack.db.raw.prepare(`UPDATE messages_meta SET meta=json_set(
      meta,
      '$.contextManifestCasSha256', ?,
      '$.contextSummary.requestCount', 2
    ) WHERE id=?`).run(manifestBlob.sha256, targetMsgId);
    stack.db.raw.prepare('INSERT OR IGNORE INTO trace_context_refs (message_id, sha256) VALUES (?, ?)').run(targetMsgId, manifestBlob.sha256);

    const url = stack.baseUrl + '/traces' + f.query;
    const html = await (await fetch(url)).text();
    const view = runTracesScriptInVm(html, {
      origin: stack.baseUrl, href: url, search: f.query,
      fetchImpl: raw => fetch(new URL(String(raw), stack.baseUrl)),
    });
    const panel = view.byId.get('detail')!;
    await waitForCondition(() => panel.innerHTML.includes('data-flow-output'));
    const head = panel.innerHTML.indexOf('data-flow-input');
    const end = panel.innerHTML.indexOf('data-flow-output');
    assert.ok(head >= 0 && end > head);
    const input = panel.innerHTML.slice(head, end);
    assert.ok(input.includes('agy · transcript_full.jsonl'), 'renderFlow must use native JSONL from cliHost');
    assert.match(panel.innerHTML, /续接会话 \/ 同轮追加/);
    assert.match(panel.innerHTML, /本轮 2 次请求共新增 \d+ 字符 · \d+ tokens（含前文共 13 轮未压缩上下文）/);
    assert.equal(input.match(/data-jump="output"/g)?.length, 1);
    assert.ok(input.includes(f.rawMarker), 'native system marker must appear inside unified Input');
    for (let i = 0; i < 13; i += 1) {
      assert.ok(input.includes(f.tasks[i]!), 'unified Input must keep round ' + (i + 1));
    }
    assert.equal(input.includes(f.tasks[13]!), false);
    assert.ok(panel.innerHTML.includes('data-native'), 'raw native JSONL drawer must render');

    const nativeDrawer = panel.querySelectorAll('details[data-native]')[0];
    assert.ok(nativeDrawer, 'expected details[data-native] element');
    nativeDrawer!.open = true;
    nativeDrawer!.ontoggle?.();
    const rawJsonl = nativeDrawer!.querySelector('pre')!.textContent;
    assert.ok(rawJsonl.includes(f.rawMarker), 'expanding raw JSONL drawer must populate records from cliHost');
    const records = rawJsonl.trimEnd().split('\n').map(line => JSON.parse(line));
    assert.equal(records.length, 96);
    assert.deepEqual(nativeDrawer.querySelector('pre')!.children.map(row => row.dataset.line),
      records.map((_, index) => '#' + (index + 1)));
    assert.ok(input.includes('原始会话 JSONL（96 条）↓'));
    assert.ok(panel.innerHTML.includes('原始会话 JSONL · transcript_full.jsonl · 共 96 条（第 1 轮至本轮完整记录）'));
    assert.ok(rawJsonl.includes(f.tasks[0]!) && rawJsonl.includes(f.tasks[12]!), 'raw JSONL drawer must include full stitched session');
  });
});

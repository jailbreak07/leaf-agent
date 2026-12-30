import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  indexIssueByIdInTx,
  indexMessageMetaInTx,
  openKernelDb,
  writeTraceBlobAtomic,
} from '../../kernel/src/index.ts';
import {
  DEFAULT_TRACE_TURN_LIMIT,
  TRACE_TEXT_REF,
  listTraceTurnsPage,
  traceOverview,
  type TraceOverview,
  type TraceTurn,
  type TurnContextManifest,
} from '../../store/src/index.ts';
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
  style: Record<string, string>;
  disabled: boolean;
  href: string;
  download: string;
  onclick: (() => unknown) | null;
  getAttribute: (name: string) => string | null;
  classList: {
    classes: Set<string>;
    add: (c: string) => void;
    remove: (c: string) => void;
    toggle: (c: string, force?: boolean) => boolean;
    contains: (c: string) => boolean;
  };
  innerHTML: string;
  textContent: string;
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

function createFakeElement(tagName: string, opts: { id?: string; dataset?: Record<string, string>; classes?: string[] } = {}): FakeElement {
  const el: FakeElement = {
    id: opts.id ?? '',
    tagName,
    dataset: { ...(opts.dataset ?? {}) },
    style: {},
    disabled: false,
    href: '',
    download: '',
    onclick: null,
    getAttribute(name: string) {
      if (name.startsWith('data-')) return el.dataset[name.slice(5)] ?? null;
      return null;
    },
    classList: createClassList(opts.classes),
    innerHTML: '',
    textContent: '',
    querySelectorAll(selector: string) {
      if (selector === '.turn') {
        const matches = [...el.innerHTML.matchAll(/class="turn([^"]*)"\s+data-id="([^"]+)"/g)];
        return matches.map((m) => {
          const item = createFakeElement('div', {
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
    search?: string;
    fetchImpl: (url: string | URL) => Promise<unknown>;
  },
) {
  const script = extractInlineScript(html);
  const byId = new Map<string, FakeElement>();
  for (const id of ['theme', 'exportHtml', 'exportAtif', 'turns', 'turnMeta', 'detail']) {
    byId.set(id, createFakeElement(id === 'turns' || id === 'detail' ? 'div' : 'button', { id }));
  }
  const filterButtons = [
    createFakeElement('button', { dataset: { filter: 'all' }, classes: ['active'] }),
    createFakeElement('button', { dataset: { filter: 'handoff' } }),
    createFakeElement('button', { dataset: { filter: 'annotated' } }),
  ];
  const savedDownloads: Array<{ name: string; text: string; type: string }> = [];
  const turnChildrenCache: { html: string; items: FakeElement[] } = { html: '', items: [] };
  const turnsEl = byId.get('turns')!;
  const detailEl = byId.get('detail')!;
  const detailTabCache: { html: string; items: FakeElement[] } = { html: '', items: [] };
  const detailOrigQueryAll = detailEl.querySelectorAll.bind(detailEl);
  detailEl.querySelectorAll = (selector: string) => {
    if (selector === 'button[data-tab]') {
      if (detailTabCache.html !== detailEl.innerHTML) {
        detailTabCache.html = detailEl.innerHTML;
        detailTabCache.items = detailOrigQueryAll(selector);
      }
      return detailTabCache.items;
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

  const body = createFakeElement('body');
  const document = {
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

  const sandbox = {
    document,
    location: { origin: opts.origin ?? 'http://127.0.0.1:4318', search: opts.search ?? '' },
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
    filterButtons,
    savedDownloads,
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
    issueId: string;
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
    issueIds: opts.secondaryIssueId ? [opts.issueId, opts.secondaryIssueId] : [opts.issueId],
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
      opts.issueId,
      `Annotation finding #${opts.index}`,
      JSON.stringify([`message:${msgId}#request:1:memory`]),
      opts.createdAt + 1,
    );
  }
  return { msgId, turnId, manifestSha: manifestBlob.sha256 };
}

describe('Trace access and export privacy', () => {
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
      assert.doesNotMatch(worldHtml, /SYSTEM_PROMPT_3|\[memory\]|HISTORY_MSG_3/, 'world tab must filter scope and input sections');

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
        requestedUrls.some((u) => u.startsWith('/api/traces/overview?') && u.includes('issueId=I2') && u.includes(`turnId=${seeded[2]!.turnId}`)),
        `expected overview request to forward issueId & turnId, got: ${JSON.stringify(requestedUrls)}`,
      );
      assert.ok(
        requestedUrls.some((u) => u === `/api/traces/turns/${encodeURIComponent(seeded[2]!.msgId)}`),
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

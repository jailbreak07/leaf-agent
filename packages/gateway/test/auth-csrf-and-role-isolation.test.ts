import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { KernelClient, KernelServer, openKernelDb, startKernel, type KernelDb } from '../../kernel/src/index.ts';
import { computeSha256 } from '../../node/src/index.ts';
import { ImStateStore } from '../src/adapters/im-state-store.ts';
import { GatewayAuth, computeSessionCapBinding } from '../src/auth.ts';
import { loadGatewayConfig } from '../src/config.ts';
import { computeDeliverableCap, parseAndVerifyDeliverableCap } from '../src/deliverables.ts';
import {
  GatewayServer,
  checkResolvedDnsForSsrf,
  findBlockedProbeAddressReason,
  getCliOnboardingFallbackCommand,
  resolveCliOnboardingActionSpec,
  startGateway,
  validateProviderApiKeyEnv,
  type DnsLookupAllFn,
} from '../src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import { assertOriginCsrfHeaders, readJsonBody } from '../src/routes/context.ts';
import { PAGE_REPLY_MAX_CHARS, verifyDeliverableCap } from '../src/routes/deliverables-page.ts';
import {
  probeProviderEndpoint,
  readRedactedProviderCredentials,
  verifyProviderConnectivity,
} from '../src/routes/onboarding.ts';
import { atomicWriteFile } from '../src/routes/uploads.ts';
import { MAX_SETTINGS_JSON_BYTES, MAX_SETTINGS_KEYS, RuntimeSettingsStore } from '../src/settings-store.ts';
import { extractCookiePair, fetchJson, rawRequest as rawHttpRequest } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const PNG_BYTES_2 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');

async function createTestStack(opts: {
  maxBodyBytes?: number;
  maxUploadBytes?: number;
  nodeCasMaxBytes?: number;
  nodeTokens?: Record<string, string>;
  requireAuth?: boolean;
  rootId?: string;
  htmlFilename?: string;
  seedIssueI100?: boolean;
} = {}) {
  const rootId = opts.rootId ?? 'root';
  const OWNER_TOKEN = 'gw-sec-owner-passphrase';
  const EDITOR_TOKEN = 'gw-sec-editor-token';
  let htmlFile = '';
  const stack = await startGatewayStack({
    prefix: 'leaf-gw-sec-hardening-',
    createWorkDir: true,
    seed: (kernelDb, paths) => {
      htmlFile = path.join(paths.workDir, opts.htmlFilename ?? 'report.html');
      fs.writeFileSync(htmlFile, '<!doctype html><html><body><h1>Report</h1></body></html>\n');
      const now = Date.now();
      kernelDb.inTransaction(() => {
        const insActor = kernelDb.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        insActor.run(rootId, 'root', 'Root', null, null, 'idle', 'gemini-4-neon', paths.workDir, 0, 0, now);
        insActor.run('worker-1', 'worker', 'Worker 1', rootId, null, 'idle', 'gemini-4-neon', paths.workDir, 0, 0, now);
        if (opts.seedIssueI100 !== false) {
          kernelDb.raw.prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, owner_exposed_at, parent_id, created_at, updated_at, meta)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run('I100', 100, 'Owner-visible Issue', '', 'doing', 2, 1, null, now, now, '{}');
        }
      });
    },
    gatewayOptions: {
      requireAuth: opts.requireAuth ?? true,
      authPassphrase: OWNER_TOKEN,
      editorToken: EDITOR_TOKEN,
      maxBodyBytes: opts.maxBodyBytes ?? 32 * 1024,
      ...(opts.maxUploadBytes !== undefined ? { maxUploadBytes: opts.maxUploadBytes } : {}),
      ...(opts.nodeCasMaxBytes !== undefined ? { nodeCasMaxBytes: opts.nodeCasMaxBytes } : {}),
      ...(opts.nodeTokens ? { nodeTokens: opts.nodeTokens } : {}),
      outbound: { pollMs: 60_000 },
    },
  });
  return {
    ...stack,
    htmlFile,
    rootId,
    ownerAuth: { Authorization: `Bearer ${OWNER_TOKEN}` },
    editorAuth: { Authorization: `Bearer ${EDITOR_TOKEN}` },
  };
}


describe('Gateway Security Hardening Regressions', () => {
  it('1 & 4) uploads: blocks symlinks/hardlinks/oversized reads, enforces raster image sniffing (415), write-once image meta, and strict SAFE_INLINE_MIMES', async () => {
    const stack = await createTestStack({ maxBodyBytes: 4096, maxUploadBytes: 4096 });
    try {
      const filesDir = path.join(stack.uploadsDir, 'files');
      const imagesDir = path.join(stack.uploadsDir, 'images');
      fs.mkdirSync(filesDir, { recursive: true });
      fs.mkdirSync(imagesDir, { recursive: true });

      const outsideSecret = path.join(stack.tmpDir, 'secret.txt');
      fs.writeFileSync(outsideSecret, 'TOP_SECRET_DATA');

      // 1a. Symlinked data file -> 403 (never leaks outsideSecret)
      fs.writeFileSync(
        path.join(filesDir, 'sym-data.meta.json'),
        JSON.stringify({ id: 'sym-data', name: 'x.txt', mime: 'text/plain', ext: '.txt', size: 15, createdAt: 1 }),
      );
      fs.symlinkSync(outsideSecret, path.join(filesDir, 'sym-data.txt'));
      const symDataRes = await fetch(`${stack.baseUrl}/api/files/sym-data`, { headers: stack.ownerAuth });
      assert.equal(symDataRes.status, 403);
      assert.equal((await symDataRes.text()).includes('TOP_SECRET_DATA'), false);

      // 1b. Symlinked meta.json -> 403
      const fakeMetaOutside = path.join(stack.tmpDir, 'fake-meta.json');
      fs.writeFileSync(fakeMetaOutside, JSON.stringify({ id: 'sym-meta', name: 'x.txt', mime: 'text/plain', ext: '.txt', size: 1, createdAt: 1 }));
      fs.writeFileSync(path.join(filesDir, 'sym-meta.txt'), 'ok');
      fs.symlinkSync(fakeMetaOutside, path.join(filesDir, 'sym-meta.meta.json'));
      const symMetaRes = await fetch(`${stack.baseUrl}/api/files/sym-meta`, { headers: stack.ownerAuth });
      assert.equal(symMetaRes.status, 403);

      // 1c. Hardlinked data file (nlink > 1) -> 403
      fs.writeFileSync(
        path.join(filesDir, 'hard-data.meta.json'),
        JSON.stringify({ id: 'hard-data', name: 'h.txt', mime: 'text/plain', ext: '.txt', size: 15, createdAt: 1 }),
      );
      fs.linkSync(outsideSecret, path.join(filesDir, 'hard-data.txt'));
      const hardRes = await fetch(`${stack.baseUrl}/api/files/hard-data`, { headers: stack.ownerAuth });
      assert.equal(hardRes.status, 403);

      // 1d. Oversized stored file exceeding maxBodyBytes -> 413
      fs.writeFileSync(
        path.join(filesDir, 'huge-file.meta.json'),
        JSON.stringify({ id: 'huge-file', name: 'big.txt', mime: 'text/plain', ext: '.txt', size: 8192, createdAt: 1 }),
      );
      fs.writeFileSync(path.join(filesDir, 'huge-file.txt'), Buffer.alloc(8192, 0x41));
      const hugeRes = await fetch(`${stack.baseUrl}/api/files/huge-file`, { headers: stack.ownerAuth });
      assert.equal(hugeRes.status, 413);

      // 4a. POST /api/images rejects non-raster payloads (SVG, HTML, PDF, plain text, truncated PNG) with 415
      for (const bad of [
        { ct: 'image/svg+xml', body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>') },
        { ct: 'text/html', body: Buffer.from('<html><script>alert(1)</script></html>') },
        { ct: 'application/pdf', body: PDF_BYTES },
        { ct: 'image/png', body: Buffer.from('not-a-png') },
        { ct: 'image/png', body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]) },
      ]) {
        const res = await fetch(`${stack.baseUrl}/api/images`, {
          method: 'POST',
          headers: { ...stack.ownerAuth, 'Content-Type': bad.ct },
          body: bad.body,
        });
        assert.equal(res.status, 415, `Expected 415 for ${bad.ct}`);
        const blob = computeSha256(bad.body);
        assert.equal(fs.existsSync(path.join(imagesDir, `${blob}.meta.json`)), false);
      }

      // 4b. POST /api/images is write-once for existing <blob>.meta.json
      const pngBlob = computeSha256(PNG_BYTES);
      const sentinelMeta = { id: pngBlob, name: 'original.png', mime: 'image/png', ext: '.png', size: PNG_BYTES.byteLength, createdAt: 12345 };
      fs.writeFileSync(path.join(imagesDir, `${pngBlob}.png`), PNG_BYTES);
      fs.writeFileSync(path.join(imagesDir, `${pngBlob}.meta.json`), JSON.stringify(sentinelMeta));

      const reupload = await fetch(`${stack.baseUrl}/api/images`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'Content-Type': 'image/png' },
        body: PNG_BYTES,
      });
      assert.equal(reupload.status, 200);
      const metaAfter = JSON.parse(fs.readFileSync(path.join(imagesDir, `${pngBlob}.meta.json`), 'utf8')) as { createdAt: number; name: string };
      assert.equal(metaAfter.createdAt, 12345, 'Existing <blob>.meta.json must not be overwritten');
      assert.equal(metaAfter.name, 'original.png');

      // 4c. sendStoredUpload emits normalizedMime || defaultMime and strict SAFE_INLINE_MIMES
      fs.writeFileSync(path.join(filesDir, 'crlf-mime.bin'), 'hello');
      fs.writeFileSync(
        path.join(filesDir, 'crlf-mime.meta.json'),
        JSON.stringify({ id: 'crlf-mime', name: 'x.bin', mime: 'text/plain\r\nX-Injected: 1', ext: '.bin', size: 5, createdAt: 1 }),
      );
      const crlfRes = await fetch(`${stack.baseUrl}/api/files/crlf-mime`, { headers: stack.ownerAuth });
      assert.equal(crlfRes.status, 200);
      assert.equal(crlfRes.headers.get('content-type'), 'application/octet-stream');
      assert.equal(crlfRes.headers.get('x-injected'), null);
      assert.match(crlfRes.headers.get('content-disposition') ?? '', /^attachment;/);

      // Valid %PDF serves inline with strict PDF CSP (and attachment + sandbox when ?download=1);
      // spoofed PDF without %PDF magic and non-allowlisted MIMEs (HTML/SVG/JSON) stay attachment + sandbox.
      const pdfUp = await fetch(`${stack.baseUrl}/api/files`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'Content-Type': 'application/pdf', 'X-File-Name': 'doc.pdf' },
        body: PDF_BYTES,
      });
      const pdfBody = (await pdfUp.json()) as { url: string };
      const pdfGet = await fetch(`${stack.baseUrl}${pdfBody.url}`, { headers: stack.ownerAuth });
      assert.equal(pdfGet.status, 200);
      assert.equal(pdfGet.headers.get('content-type'), 'application/pdf');
      assert.match(pdfGet.headers.get('content-disposition') ?? '', /^inline;/);
      assert.equal(
        pdfGet.headers.get('content-security-policy'),
        "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'self'; frame-ancestors 'self'",
      );
      assert.equal(pdfGet.headers.get('accept-ranges'), 'bytes');

      const pdfDownload = await fetch(`${stack.baseUrl}${pdfBody.url}?download=1`, { headers: stack.ownerAuth });
      assert.equal(pdfDownload.status, 200);
      assert.match(pdfDownload.headers.get('content-disposition') ?? '', /^attachment;/);
      assert.equal(pdfDownload.headers.get('content-security-policy'), 'sandbox');

      const spoofPdfUp = await fetch(`${stack.baseUrl}/api/files`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'Content-Type': 'application/pdf', 'X-File-Name': 'fake.pdf' },
        body: '<script>alert(1)</script>',
      });
      const spoofPdfBody = (await spoofPdfUp.json()) as { url: string; mime: string };
      assert.equal(spoofPdfBody.mime, 'application/octet-stream');
      const spoofPdfGet = await fetch(`${stack.baseUrl}${spoofPdfBody.url}`, { headers: stack.ownerAuth });
      assert.equal(spoofPdfGet.status, 200);
      assert.match(spoofPdfGet.headers.get('content-disposition') ?? '', /^attachment;/);
      assert.equal(spoofPdfGet.headers.get('content-security-policy'), 'sandbox');

      const htmlUp = await fetch(`${stack.baseUrl}/api/files`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'Content-Type': 'text/html', 'X-File-Name': 'x.html' },
        body: '<html><script>alert(1)</script></html>',
      });
      const htmlBody = (await htmlUp.json()) as { url: string };
      const htmlGet = await fetch(`${stack.baseUrl}${htmlBody.url}`, { headers: stack.ownerAuth });
      assert.equal(htmlGet.status, 200);
      assert.match(htmlGet.headers.get('content-disposition') ?? '', /^attachment;/);
      assert.equal(htmlGet.headers.get('content-security-policy'), 'sandbox');

      const txtUp = await fetch(`${stack.baseUrl}/api/files`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'Content-Type': 'text/plain', 'X-File-Name': 'readme.txt' },
        body: 'hello',
      });
      const txtBody = (await txtUp.json()) as { url: string };
      const txtGet = await fetch(`${stack.baseUrl}${txtBody.url}`, { headers: stack.ownerAuth });
      assert.equal(txtGet.status, 200);
      assert.match(txtGet.headers.get('content-disposition') ?? '', /^inline;/);
    } finally {
      await stack.cleanup();
    }
  });

  it('2) settings: gates replace & global runtime/concurrency keys on owner, strips replace key, blocks prototype pollution (400), and caps size/keys (413)', async () => {
    const stack = await createTestStack();
    try {
      // Editor CAN write allowlisted top-level UI preferences (`theme` / `uiPrefs`), while unallowlisted keys are 403 (F-04)
      const editorUi = await fetch(`${stack.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { ...stack.editorAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'theme', value: 'dark' }),
      });
      assert.equal(editorUi.status, 200);
      const editorCustomKey = await fetch(`${stack.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { ...stack.editorAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'ui.skin', value: 'slate' }),
      });
      assert.equal(editorCustomKey.status, 403);

      // Editor CANNOT use replace: true (403)
      const editorReplace = await fetch(`${stack.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { ...stack.editorAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ replace: true, uiDensity: 'compact' }),
      });
      assert.equal(editorReplace.status, 403);

      // Editor CANNOT write global runtime/concurrency keys (403)
      for (const payload of [
        { key: 'rootRuntime', value: 'codex-cli' },
        { key: 'projectRuntime', value: 'claude-cli' },
        { key: 'runtimeMode', value: 'agy-cli' },
        { key: 'runtime.root', value: 'agy-cli' },
        { key: 'runtime.worker-1', value: 'codex-cli' },
        { key: 'defaultModel', value: 'openai/gpt-5' },
        { key: 'maxConcurrent', value: 16 },
      ]) {
        const res = await fetch(`${stack.baseUrl}/api/settings`, {
          method: 'POST',
          headers: { ...stack.editorAuth, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 403, `Editor must be forbidden from setting ${payload.key}`);
      }

      // Owner CAN use PUT { replace: true, ... } and "replace" is NEVER persisted into settings.json
      const ownerReplace = await fetch(`${stack.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { ...stack.ownerAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ replace: true, uiDensity: 'compact', maxConcurrent: 8 }),
      });
      assert.equal(ownerReplace.status, 200);
      const ownerReplaceBody = (await ownerReplace.json()) as { settings: Record<string, unknown> };
      assert.equal(Object.hasOwn(ownerReplaceBody.settings, 'replace'), false);
      assert.equal(ownerReplaceBody.settings.uiDensity, 'compact');
      assert.equal(ownerReplaceBody.settings.maxConcurrent, 8);
      const onDisk = JSON.parse(fs.readFileSync(stack.settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(Object.hasOwn(onDisk, 'replace'), false, '"replace" must never be persisted to settings.json');
      assert.equal(onDisk.theme, undefined, 'replace: true should replace previous settings');

      // Prototype-pollution keys rejected with 400 (raw JSON so "__proto__" is an own key)
      for (const rawJson of [
        '{"key":"__proto__","value":"x"}',
        '{"key":"constructor","value":"x"}',
        '{"key":"prototype","value":"x"}',
        '{"key":"ui.skin","scope":"__proto__","value":"x"}',
        '{"key":"nested","value":{"__proto__":{"polluted":true}}}',
        '{"settings":{"__proto__":{"polluted":true}}}',
        '{"settings":{"constructor":{"prototype":{"polluted":true}}}}',
      ]) {
        const res = await rawHttpRequest(`${stack.baseUrl}/api/settings`, {
          method: 'POST',
          headers: { ...stack.ownerAuth, 'Content-Type': 'application/json' },
          body: rawJson,
        });
        assert.equal(res.status, 400, `Expected 400 for prototype pollution payload: ${rawJson}`);
      }
      assert.equal(({} as Record<string, unknown>).polluted, undefined);

      // RuntimeSettingsStore direct cap checks (> MAX_SETTINGS_KEYS and > MAX_SETTINGS_JSON_BYTES)
      const directStore = new RuntimeSettingsStore(path.join(stack.tmpDir, 'direct-settings.json'));
      const tooManyKeys: Record<string, unknown> = {};
      for (let i = 0; i < MAX_SETTINGS_KEYS + 1; i += 1) tooManyKeys[`k_${i}`] = i;
      assert.throws(
        () => directStore.setPatch(tooManyKeys),
        (err: unknown) => (err as { status?: number }).status === 413,
      );

      assert.throws(
        () => directStore.setPatch({ bigBlob: 'x'.repeat(MAX_SETTINGS_JSON_BYTES + 128) }),
        (err: unknown) => (err as { status?: number }).status === 413,
      );

      // Direct setPatch also rejects __proto__ and builds with null-prototype
      assert.throws(
        () => directStore.setPatch(JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>),
        (err: unknown) => (err as { status?: number }).status === 400,
      );
    } finally {
      await stack.cleanup();
    }
  });

  it('3) CAS HEAD /api/node/cas/:sha256 uses metadata-only statSync without reading/decompressing payload', async () => {
    const stack = await createTestStack({
      nodeTokens: { 'cas-node': 'cas-secret-token' },
      nodeCasMaxBytes: 1024,
    });
    try {
      const nodeHeaders = { Authorization: 'Bearer cas-secret-token' };

      // 3a. Raw blob with corrupted bytes on disk -> HEAD returns 200 (never hashes/reads file), GET returns 500 integrity error
      const rawPayload = Buffer.from('expected-raw-content');
      const rawSha = computeSha256(rawPayload);
      stack.gateway.nodeBridge.wssServer.leaseMachine.assignTurn('fixture-rawSha', 'cas-node', Date.now(), 1, { blobRefs: [rawSha] });
      const rawDir = path.join(stack.tracesDir, rawSha.slice(0, 2));
      fs.mkdirSync(rawDir, { recursive: true });
      fs.writeFileSync(path.join(rawDir, rawSha), Buffer.from('corrupted-same-len!!'), { mode: 0o600 });

      const headRaw = await fetch(`${stack.baseUrl}/api/node/cas/${rawSha}`, { method: 'HEAD', headers: nodeHeaders });
      assert.equal(headRaw.status, 200);
      assert.equal(Number(headRaw.headers.get('content-length')), 20);
      assert.equal(headRaw.headers.get('etag'), `"${rawSha}"`);

      const getRaw = await fetch(`${stack.baseUrl}/api/node/cas/${rawSha}`, { method: 'GET', headers: nodeHeaders });
      assert.equal(getRaw.status, 500);

      // 3b. Zstd decompression bomb (> nodeCasMaxBytes) -> HEAD returns 200 metadata-only (no Content-Length, no decompression), GET returns 413
      const bombRaw = Buffer.alloc(16 * 1024, 0x42);
      const bombSha = computeSha256(bombRaw);
      stack.gateway.nodeBridge.wssServer.leaseMachine.assignTurn('fixture-bombSha', 'cas-node', Date.now(), 1, { blobRefs: [bombSha] });
      const bombDir = path.join(stack.tracesDir, bombSha.slice(0, 2));
      fs.mkdirSync(bombDir, { recursive: true });
      fs.writeFileSync(path.join(bombDir, `${bombSha}.zst`), zstdCompressSync(bombRaw), { mode: 0o600 });

      const headBomb = await fetch(`${stack.baseUrl}/api/node/cas/${bombSha}`, { method: 'HEAD', headers: nodeHeaders });
      assert.equal(headBomb.status, 200);
      assert.equal(headBomb.headers.get('content-length'), null, 'HEAD on .zst omits Content-Length without decompressing');
      assert.equal(headBomb.headers.get('etag'), `"${bombSha}"`);

      const getBomb = await fetch(`${stack.baseUrl}/api/node/cas/${bombSha}`, { method: 'GET', headers: nodeHeaders });
      assert.equal(getBomb.status, 413);

      // 3c. Oversized raw blob -> HEAD returns 413 from fstat without reading
      const overRaw = Buffer.alloc(2048, 0x43);
      const overSha = computeSha256(overRaw);
      stack.gateway.nodeBridge.wssServer.leaseMachine.assignTurn('fixture-overSha', 'cas-node', Date.now(), 1, { blobRefs: [overSha] });
      const overDir = path.join(stack.tracesDir, overSha.slice(0, 2));
      fs.mkdirSync(overDir, { recursive: true });
      fs.writeFileSync(path.join(overDir, overSha), overRaw, { mode: 0o600 });
      const headOver = await fetch(`${stack.baseUrl}/api/node/cas/${overSha}`, { method: 'HEAD', headers: nodeHeaders });
      assert.equal(headOver.status, 413);

      // 3d. Symlinked CAS blob -> HEAD returns 404 (O_NOFOLLOW)
      const symSha = 'b'.repeat(64);
      stack.gateway.nodeBridge.wssServer.leaseMachine.assignTurn('fixture-symSha', 'cas-node', Date.now(), 1, { blobRefs: [symSha] });
      const symDir = path.join(stack.tracesDir, symSha.slice(0, 2));
      fs.mkdirSync(symDir, { recursive: true });
      fs.symlinkSync(path.join(rawDir, rawSha), path.join(symDir, symSha));
      const headSym = await fetch(`${stack.baseUrl}/api/node/cas/${symSha}`, { method: 'HEAD', headers: nodeHeaders });
      assert.equal(headSym.status, 404);
    } finally {
      await stack.cleanup();
    }
  });

  it('5) deliverables-page: enforces auth -> CSRF -> ?cap= -> target order and O_NOFOLLOW + bounded page-state reads', async () => {
    const stack = await createTestStack();
    try {
      const encoded = encodeURIComponent(stack.htmlFile);
      const missingEncoded = encodeURIComponent(path.join(stack.workDir, 'does-not-exist.html'));

      // 5a. Unauthenticated requests with bad ?cap= MUST return 401 (no unauthenticated ?cap= HMAC oracle)
      const unauthReply = await fetch(`${stack.baseUrl}/api/deliverables/${encoded}/1/page/reply?cap=invalid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hello' }),
      });
      assert.equal(unauthReply.status, 401);

      const unauthStateGet = await fetch(`${stack.baseUrl}/api/deliverables/${encoded}/1/page/state?cap=invalid`);
      assert.equal(unauthStateGet.status, 401);

      const unauthStatePut = await fetch(`${stack.baseUrl}/api/deliverables/${encoded}/1/page/state?cap=invalid`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: { a: 1 } }),
      });
      assert.equal(unauthStatePut.status, 401);

      // 5b. Authenticated cross-origin POST/PUT must fail with 403 CSRF_ORIGIN_DENIED BEFORE ?cap= or target 404 probe
      for (const reqSpec of [
        { method: 'POST', url: `${stack.baseUrl}/api/deliverables/${missingEncoded}/1/page/reply?cap=invalid`, body: '{"text":"hi"}', auth: stack.ownerAuth },
        { method: 'PUT', url: `${stack.baseUrl}/api/deliverables/${missingEncoded}/1/page/state?cap=invalid`, body: '{"state":{"a":1}}', auth: stack.editorAuth },
      ]) {
        const res = await rawHttpRequest(reqSpec.url, {
          method: reqSpec.method,
          headers: { ...reqSpec.auth, 'Content-Type': 'application/json', Origin: 'https://evil.example' },
          body: reqSpec.body,
        });
        assert.equal(res.status, 403);
        const json = JSON.parse(res.body.toString('utf8')) as { code: string };
        assert.equal(json.code, 'CSRF_ORIGIN_DENIED');
      }

      // 5c. readPersistedPageState refuses symlinked and oversized page-state files (returns state: null)
      const putOk = await fetch(`${stack.baseUrl}/api/deliverables/${encoded}/1/page/state`, {
        method: 'PUT',
        headers: { ...stack.editorAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: { step: 1 } }),
      });
      assert.equal(putOk.status, 200);

      const stateDir = path.join(path.dirname(stack.settingsPath), 'page-state');
      const stateFiles = fs.readdirSync(stateDir).filter((f) => f.endsWith('.json'));
      assert.equal(stateFiles.length, 1);
      const stateFile = path.join(stateDir, stateFiles[0]!);

      // Replace with oversized file (> 32 KiB + 1024)
      fs.writeFileSync(stateFile, JSON.stringify({ state: { big: 'a'.repeat(35 * 1024) }, updatedAt: 1 }));
      const oversizedGet = await fetch(`${stack.baseUrl}/api/deliverables/${encoded}/1/page/state`, { headers: stack.editorAuth });
      assert.equal(oversizedGet.status, 200);
      assert.deepEqual(await oversizedGet.json(), { ok: true, state: null });

      // Replace with symlink
      const externalJson = path.join(stack.tmpDir, 'external-state.json');
      fs.writeFileSync(externalJson, JSON.stringify({ state: { leaked: true }, updatedAt: 1 }));
      fs.unlinkSync(stateFile);
      fs.symlinkSync(externalJson, stateFile);
      const symlinkGet = await fetch(`${stack.baseUrl}/api/deliverables/${encoded}/1/page/state`, { headers: stack.editorAuth });
      assert.equal(symlinkGet.status, 200);
      assert.deepEqual(await symlinkGet.json(), { ok: true, state: null });
    } finally {
      await stack.cleanup();
    }
  });

  it('6) issues & context: enforces CSRF on challenge endpoints, Origin Host/scheme consistency, and clean 413 flushing in readJsonBody', async () => {
    const stack = await createTestStack({ maxBodyBytes: 256 });
    try {
      // 6a. Retired POST /api/issues/:id/challenge/(approve|reject) returns 404
      for (const verb of ['approve', 'reject'] as const) {
        const retired = await rawHttpRequest(`${stack.baseUrl}/api/issues/I100/challenge/${verb}`, {
          method: 'POST',
          headers: { ...stack.ownerAuth, Origin: stack.baseUrl, 'Sec-Fetch-Site': 'same-origin' },
        });
        assert.equal(retired.status, 404);
      }

      // 6b. assertOriginCsrfHeaders: rejects missing/empty Host when Origin is set, and rejects scheme mismatches
      const makeReq = (headers: Record<string, string>, encrypted = false) =>
        ({ headers, socket: { encrypted } }) as unknown as http.IncomingMessage;

      assert.throws(
        () => assertOriginCsrfHeaders(makeReq({ origin: 'http://127.0.0.1:8080' })),
        (err: unknown) => (err as { status?: number; code?: string }).status === 403 && (err as { code?: string }).code === 'CSRF_ORIGIN_DENIED',
      );
      assert.throws(
        () => assertOriginCsrfHeaders(makeReq({ origin: 'https://127.0.0.1:8080', host: '127.0.0.1:8080' }, false)),
        (err: unknown) => (err as { status?: number; code?: string }).code === 'CSRF_ORIGIN_DENIED',
      );
      assert.throws(
        () => assertOriginCsrfHeaders(makeReq({ origin: 'http://leaf.example', host: 'leaf.example', 'x-forwarded-proto': 'https' }, false), { trustProxy: true }),
        (err: unknown) => (err as { status?: number; code?: string }).code === 'CSRF_ORIGIN_DENIED',
      );
      // Matching schemes succeed
      assert.doesNotThrow(() =>
        assertOriginCsrfHeaders(makeReq({ origin: 'http://127.0.0.1:8080', host: '127.0.0.1:8080' }, false)),
      );
      assert.doesNotThrow(() =>
        assertOriginCsrfHeaders(makeReq({ origin: 'https://leaf.example', host: 'leaf.example', 'x-forwarded-proto': 'https' }, false), { trustProxy: true }),
      );
      assert.doesNotThrow(() =>
        assertOriginCsrfHeaders(makeReq({ origin: 'https://leaf.example', host: 'leaf.example' }, true)),
      );
      // A reverse proxy may rewrite Host to its loopback upstream. The
      // operator-configured public console origin is accepted in that case,
      // while an unrelated site remains rejected.
      assert.doesNotThrow(() =>
        assertOriginCsrfHeaders(
          makeReq({ origin: 'https://partner.example', host: '127.0.0.1:13140' }, false),
          { consoleBaseUrl: 'https://partner.example' },
        ),
      );
      assert.throws(
        () => assertOriginCsrfHeaders(
          makeReq({ origin: 'https://partner.example', host: 'evil.example' }, true),
          { consoleBaseUrl: 'https://partner.example' },
        ),
        (err: unknown) => (err as { status?: number; code?: string }).status === 403 && (err as { code?: string }).code === 'CSRF_ORIGIN_DENIED',
      );
      assert.throws(
        () => assertOriginCsrfHeaders(
          makeReq({ origin: 'https://evil.example', host: '127.0.0.1:13140' }, false),
          { consoleBaseUrl: 'https://partner.example' },
        ),
        (err: unknown) => (err as { status?: number; code?: string }).status === 403 && (err as { code?: string }).code === 'CSRF_ORIGIN_DENIED',
      );

      // 6c. readJsonBody rejects upfront oversized Content-Length BEFORE reading stalled body, and flushes 413 cleanly on chunked overflow
      const stalled413 = await new Promise<{ status: number; connection: string | undefined }>((resolve, reject) => {
        const timer = setTimeout(() => { req.destroy(); reject(new Error('Timed out waiting for early 413')); }, 2000);
        const req = http.request(
          {
            host: '127.0.0.1',
            port: stack.port,
            method: 'POST',
            path: '/api/settings',
            headers: { ...stack.ownerAuth, 'Content-Type': 'application/json', 'Content-Length': '1048576' },
          },
          (res) => {
            clearTimeout(timer);
            res.resume();
            resolve({ status: res.statusCode ?? 0, connection: res.headers.connection });
            req.destroy();
          },
        );
        req.on('error', (err) => { clearTimeout(timer); reject(err); });
        req.flushHeaders();
      });
      assert.equal(stalled413.status, 413);
      assert.equal(stalled413.connection?.toLowerCase(), 'close');

      // Streaming chunked overflow (no Content-Length) calls req.pause() instead of req.destroy() and flushes 413 cleanly
      const pt = new PassThrough();
      let paused = false;
      let destroyed = false;
      const origPause = pt.pause.bind(pt);
      const origDestroy = pt.destroy.bind(pt);
      pt.pause = (() => { paused = true; return origPause(); }) as typeof pt.pause;
      pt.destroy = ((...args: Parameters<typeof pt.destroy>) => { destroyed = true; return origDestroy(...args); }) as typeof pt.destroy;
      const streamReq = pt as unknown as http.IncomingMessage;
      streamReq.headers = { 'content-type': 'application/json' };
      const readPromise = readJsonBody(streamReq, 256);
      pt.write(Buffer.alloc(200, 0x61));
      pt.write(Buffer.alloc(200, 0x62));
      await assert.rejects(
        () => readPromise,
        (err: unknown) => (err as { status?: number; code?: string }).status === 413 && (err as { code?: string }).code === 'PAYLOAD_TOO_LARGE',
      );
      assert.equal(paused, true, 'readJsonBody must pause request stream on 413');
      assert.equal(destroyed, false, 'readJsonBody must not destroy request stream on 413');

      // Real chunked HTTP POST exceeding maxBodyBytes flushes 413 JSON cleanly
      const chunked413 = await new Promise<{ status: number; body: string; connection: string | undefined }>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: stack.port,
            method: 'POST',
            path: '/api/settings',
            headers: { ...stack.ownerAuth, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
              connection: res.headers.connection,
            }));
          },
        );
        req.on('error', () => { /* server may close socket after sending 413 */ });
        req.write(JSON.stringify({ key: 'big', value: 'x'.repeat(512) }));
        req.end();
      });
      assert.equal(chunked413.status, 413);
      assert.equal((JSON.parse(chunked413.body) as { code: string }).code, 'PAYLOAD_TOO_LARGE');
      assert.equal(chunked413.connection?.toLowerCase(), 'close');
    } finally {
      await stack.cleanup();
    }
  });

  it('7) agents-and-ops: blocks editor from stopping/interrupting root actor and gates worker controls by role', async () => {
    const stack = await createTestStack({ rootId: 'agent-root' });
    try {
      // Editor CANNOT interrupt or stop non-root worker either -> 403 (F-02)
      const editorWorkerInterrupt = await fetch(`${stack.baseUrl}/api/agents/worker-1/interrupt`, {
        method: 'POST',
        headers: { ...stack.editorAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'pause' }),
      });
      assert.equal(editorWorkerInterrupt.status, 403);

      const editorWorkerStop = await fetch(`${stack.baseUrl}/api/agents/worker-1/stop`, {
        method: 'POST',
        headers: { ...stack.editorAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'done' }),
      });
      assert.equal(editorWorkerStop.status, 403);

      // Owner CAN interrupt and stop non-root worker
      const ownerWorkerInterrupt = await fetch(`${stack.baseUrl}/api/agents/worker-1/interrupt`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'pause' }),
      });
      assert.equal(ownerWorkerInterrupt.status, 200);

      const ownerWorkerStop = await fetch(`${stack.baseUrl}/api/agents/worker-1/stop`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'done' }),
      });
      assert.equal(ownerWorkerStop.status, 200);
      assert.equal(stack.gateway.store.getAgent('worker-1')?.status, 'killed');

      // Editor CANNOT interrupt or stop the root actor (both literal 'root' and custom-ID kind='root') -> 403
      for (const rootTarget of ['root', 'agent-root']) {
        const editorRootInterrupt = await fetch(`${stack.baseUrl}/api/agents/${rootTarget}/interrupt`, {
          method: 'POST',
          headers: { ...stack.editorAuth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ input: 'halt' }),
        });
        assert.equal(editorRootInterrupt.status, 403, `Editor must not interrupt ${rootTarget}`);

        const editorRootStop = await fetch(`${stack.baseUrl}/api/agents/${rootTarget}/stop`, {
          method: 'POST',
          headers: { ...stack.editorAuth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'attempt' }),
        });
        assert.equal(editorRootStop.status, 403, `Editor must not stop ${rootTarget}`);

      }

      // The owner can cancel the root's turn but cannot terminate the root.
      const ownerRootInterrupt = await fetch(`${stack.baseUrl}/api/agents/agent-root/interrupt`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'pause root' }),
      });
      assert.equal(ownerRootInterrupt.status, 200);

      const ownerRootStop = await fetchJson(`${stack.baseUrl}/api/agents/agent-root/stop`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'maintenance' }),
      });
      assert.equal(ownerRootStop.status, 409);
      assert.equal(ownerRootStop.body.code, 'CONFLICT');
      assert.equal(stack.gateway.store.getAgent('agent-root')?.status, 'idle');
    } finally {
      await stack.cleanup();
    }
  });
});

describe('Gateway Adversarial Hardening Regressions (NB1, NB3, NB5, NB6, NB7)', () => {
  it('NB1: uploads writeOnce avoids nlink===2 window, heals crash-bricked nlink>1 blobs, preserves healthy write-once meta, and fails closed on symlinks', async () => {
    const stack = await createTestStack({ htmlFilename: 'page.html', seedIssueI100: false, maxBodyBytes: 64 * 1024, rootId: 'agent-root', htmlFilename: 'page.html', seedIssueI100: false, maxBodyBytes: 64 * 1024 });
    try {
      const imagesDir = path.join(stack.uploadsDir, 'images');
      const blob = computeSha256(PNG_BYTES);
      const imgPath = path.join(imagesDir, `${blob}.png`);
      const metaPath = path.join(imagesDir, `${blob}.meta.json`);

      // 1. Fresh upload via POST /api/images produces nlink === 1 immediately and concurrent GETs never see 403
      const post1 = await fetch(`${stack.baseUrl}/api/images`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'Content-Type': 'image/png' },
        body: PNG_BYTES,
      });
      assert.equal(post1.status, 200);
      assert.equal(fs.lstatSync(imgPath).nlink, 1);
      assert.equal(fs.lstatSync(metaPath).nlink, 1);

      // Concurrent POST + GET hammer on a fresh blob must never produce 403 (nlink === 2)
      const blob2 = computeSha256(PNG_BYTES_2);
      const concurrent = await Promise.all([
        ...Array.from({ length: 6 }, () =>
          fetch(`${stack.baseUrl}/api/images`, {
            method: 'POST',
            headers: { ...stack.ownerAuth, 'Content-Type': 'image/png' },
            body: PNG_BYTES_2,
          }).then((r) => r.status),
        ),
        ...Array.from({ length: 12 }, () =>
          fetch(`${stack.baseUrl}/api/images/${blob2}`, { headers: stack.ownerAuth }).then((r) => r.status),
        ),
      ]);
      for (const status of concurrent.slice(0, 6)) {
        assert.equal(status, 200, 'Concurrent POST /api/images must succeed');
      }
      for (const status of concurrent.slice(6)) {
        assert.ok(status === 200 || status === 404, `Concurrent GET /api/images/:sha must be 200 or 404, never 403; got ${status}`);
      }
      const get2 = await fetch(`${stack.baseUrl}/api/images/${blob2}`, { headers: stack.ownerAuth });
      assert.equal(get2.status, 200);
      assert.equal(Buffer.from(await get2.arrayBuffer()).equals(PNG_BYTES_2), true);

      // 2. Crash-bricked nlink === 2 recovery: hardlink both <sha>.png and <sha>.meta.json to orphan tmp files
      const orphanImg = path.join(imagesDir, `${blob}.png.crash.tmp`);
      const orphanMeta = path.join(imagesDir, `${blob}.meta.json.crash.tmp`);
      fs.linkSync(imgPath, orphanImg);
      fs.linkSync(metaPath, orphanMeta);
      assert.equal(fs.lstatSync(imgPath).nlink, 2);
      assert.equal(fs.lstatSync(metaPath).nlink, 2);

      // Before heal, readBoundedRegularFileNoFollow rejects nlink === 2 with 403
      const brickedGet = await fetch(`${stack.baseUrl}/api/images/${blob}`, { headers: stack.ownerAuth });
      assert.equal(brickedGet.status, 403);

      // Re-uploading the same blob heals both target files atomically back to nlink === 1
      const healPost = await fetch(`${stack.baseUrl}/api/images`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'Content-Type': 'image/png' },
        body: PNG_BYTES,
      });
      assert.equal(healPost.status, 200);
      assert.equal(fs.lstatSync(imgPath).nlink, 1);
      assert.equal(fs.lstatSync(metaPath).nlink, 1);

      const healedGet = await fetch(`${stack.baseUrl}/api/images/${blob}`, { headers: stack.ownerAuth });
      assert.equal(healedGet.status, 200);
      assert.equal(Buffer.from(await healedGet.arrayBuffer()).equals(PNG_BYTES), true);

      // 3. Healthy nlink === 1 writeOnce fast-path still does NOT overwrite existing file
      const writtenAgain = atomicWriteFile(imagesDir, `${blob}.meta.json`, JSON.stringify({ overwritten: true }), { writeOnce: true });
      assert.equal(writtenAgain, false);
      const parsedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { id?: string; overwritten?: boolean };
      assert.equal(parsedMeta.id, blob);
      assert.equal(parsedMeta.overwritten, undefined);

      // 4. Symlink at target path fails closed and never overwrites external target
      const victimPath = path.join(stack.tmpDir, 'victim-upload.txt');
      fs.writeFileSync(victimPath, 'KEEP_INTACT');
      const symName = 'symlink-target.png';
      fs.symlinkSync(victimPath, path.join(imagesDir, symName));
      assert.throws(
        () => atomicWriteFile(imagesDir, symName, PNG_BYTES, { writeOnce: true }),
        (err: unknown) => (err as { status?: number; code?: string }).status === 403 && (err as { code?: string }).code === 'FORBIDDEN',
      );
      assert.equal(fs.readFileSync(victimPath, 'utf8'), 'KEEP_INTACT');
      assert.equal(fs.lstatSync(path.join(imagesDir, symName)).isSymbolicLink(), true);

      // 5. Symlink at baseDir fails closed
      const outsideDir = path.join(stack.tmpDir, 'outside-uploads-dir');
      fs.mkdirSync(outsideDir, { recursive: true });
      const symDir = path.join(stack.tmpDir, 'sym-uploads-dir');
      fs.symlinkSync(outsideDir, symDir);
      assert.throws(
        () => atomicWriteFile(symDir, 'a.png', PNG_BYTES, { writeOnce: true }),
        (err: unknown) => (err as { status?: number; code?: string }).status === 403 && (err as { code?: string }).code === 'FORBIDDEN',
      );
      assert.deepEqual(fs.readdirSync(outsideDir), []);
    } finally {
      await stack.cleanup();
    }
  });

  it('NB3: assertOriginCsrfHeaders normalizes default ports (:443/:80) on Host while rejecting malformed, cross-origin, cross-scheme, and non-default mismatched ports', () => {
    const makeReq = (headers: Record<string, string>, encrypted = false) =>
      ({ headers, socket: { encrypted } }) as unknown as http.IncomingMessage;

    // Default-port normalization MUST succeed
    assert.doesNotThrow(() =>
      assertOriginCsrfHeaders(makeReq({ origin: 'https://example.com', host: 'example.com:443' }, true)),
    );
    assert.doesNotThrow(() =>
      assertOriginCsrfHeaders(makeReq({ origin: 'https://example.com', host: 'EXAMPLE.COM:443', 'x-forwarded-proto': 'https' }, false), { trustProxy: true }),
    );
    assert.doesNotThrow(() =>
      assertOriginCsrfHeaders(makeReq({ origin: 'https://example.com:443', host: 'example.com' }, true)),
    );
    assert.doesNotThrow(() =>
      assertOriginCsrfHeaders(makeReq({ origin: 'http://example.com', host: 'example.com:80' }, false)),
    );
    assert.doesNotThrow(() =>
      assertOriginCsrfHeaders(makeReq({ origin: 'http://example.com:80', host: 'example.com' }, false)),
    );
    assert.doesNotThrow(() =>
      assertOriginCsrfHeaders(makeReq({ origin: 'https://[::1]', host: '[::1]:443' }, true)),
    );
    assert.doesNotThrow(() =>
      assertOriginCsrfHeaders(makeReq({ origin: 'http://example.com:8080', host: 'example.com:8080' }, false)),
    );

    // Mismatched non-default ports, cross-origin, cross-scheme, and malformed Host MUST fail with 403 CSRF_ORIGIN_DENIED
    const rejectedCases: Array<{ label: string; headers: Record<string, string>; encrypted?: boolean }> = [
      { label: 'http origin with :443 host', headers: { origin: 'http://example.com', host: 'example.com:443' }, encrypted: false },
      { label: 'https origin with :80 host', headers: { origin: 'https://example.com', host: 'example.com:80' }, encrypted: true },
      { label: 'mismatched non-default ports', headers: { origin: 'http://example.com:8080', host: 'example.com:8081' }, encrypted: false },
      { label: 'cross-origin with :443 host', headers: { origin: 'https://evil.example', host: 'example.com:443' }, encrypted: true },
      { label: 'cross-scheme http origin over xfp https', headers: { origin: 'http://example.com', host: 'example.com:80', 'x-forwarded-proto': 'https' }, encrypted: false },
      { label: 'malformed port in Host', headers: { origin: 'https://example.com', host: 'example.com:99999' }, encrypted: true },
      { label: 'whitespace in Host', headers: { origin: 'https://example.com', host: 'example.com evil.com' }, encrypted: true },
      { label: 'userinfo in Host', headers: { origin: 'https://example.com', host: 'user@example.com' }, encrypted: true },
      { label: 'path in Host', headers: { origin: 'https://example.com', host: 'example.com/foo' }, encrypted: true },
      { label: 'query in Host', headers: { origin: 'https://example.com', host: 'example.com?a=1' }, encrypted: true },
      { label: 'fragment in Host', headers: { origin: 'https://example.com', host: 'example.com#x' }, encrypted: true },
      { label: 'backslash in Host', headers: { origin: 'https://example.com', host: 'example.com\\evil' }, encrypted: true },
      { label: 'empty hostname with port', headers: { origin: 'https://example.com', host: ':443' }, encrypted: true },
    ];
    for (const tc of rejectedCases) {
      assert.throws(
        () => assertOriginCsrfHeaders(makeReq(tc.headers, tc.encrypted ?? false), { trustProxy: true }),
        (err: unknown) =>
          (err as { status?: number; code?: string }).status === 403 &&
          (err as { code?: string }).code === 'CSRF_ORIGIN_DENIED',
        `Expected 403 CSRF_ORIGIN_DENIED for ${tc.label}`,
      );
    }
  });

  it('NB5: deliverables-page and RuntimeSettingsStore reject target & parent-dir symlinks and write atomically with 0o600', async () => {
    const stack = await createTestStack({ htmlFilename: 'page.html', seedIssueI100: false, maxBodyBytes: 64 * 1024, rootId: 'agent-root', htmlFilename: 'page.html', seedIssueI100: false, maxBodyBytes: 64 * 1024 });
    try {
      const encoded = encodeURIComponent(stack.htmlFile);
      const stateDir = path.join(path.dirname(stack.settingsPath), 'page-state');

      // 1. deliverables-page: normal PUT creates 0o600 regular file
      const put1 = await fetch(`${stack.baseUrl}/api/deliverables/${encoded}/1/page/state`, {
        method: 'PUT',
        headers: { ...stack.editorAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: { tab: 'overview' } }),
      });
      assert.equal(put1.status, 200);
      const stateFiles = fs.readdirSync(stateDir).filter((f) => f.endsWith('.json'));
      assert.equal(stateFiles.length, 1);
      const stateFile = path.join(stateDir, stateFiles[0]!);
      assert.equal(fs.lstatSync(stateFile).mode & 0o777, 0o600);

      // 2. deliverables-page: replace target file with symlink -> PUT fails closed (403) and leaves victim untouched
      const pageVictim = path.join(stack.tmpDir, 'page-victim.json');
      fs.writeFileSync(pageVictim, '{"secret":"untouched"}\n');
      fs.unlinkSync(stateFile);
      fs.symlinkSync(pageVictim, stateFile);

      const putSymTarget = await fetch(`${stack.baseUrl}/api/deliverables/${encoded}/1/page/state`, {
        method: 'PUT',
        headers: { ...stack.editorAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: { pwned: true } }),
      });
      assert.equal(putSymTarget.status, 403);
      assert.equal(fs.readFileSync(pageVictim, 'utf8'), '{"secret":"untouched"}\n');
      assert.equal(fs.lstatSync(stateFile).isSymbolicLink(), true);
      assert.deepEqual(fs.readdirSync(stateDir).filter((f) => f.endsWith('.tmp')), []);

      // 3. deliverables-page: replace page-state parent directory with symlink -> PUT fails closed (403)
      fs.rmSync(stateDir, { recursive: true, force: true });
      const outsideStateDir = path.join(stack.tmpDir, 'outside-page-state');
      fs.mkdirSync(outsideStateDir, { recursive: true });
      fs.symlinkSync(outsideStateDir, stateDir);

      const putSymDir = await fetch(`${stack.baseUrl}/api/deliverables/${encoded}/1/page/state`, {
        method: 'PUT',
        headers: { ...stack.editorAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: { pwned: true } }),
      });
      assert.equal(putSymDir.status, 403);
      assert.deepEqual(fs.readdirSync(outsideStateDir), []);

      // 4. RuntimeSettingsStore: symlink target rejected on both merge & replace, readAll refuses symlink
      const settingsVictim = path.join(stack.tmpDir, 'settings-victim.json');
      fs.writeFileSync(settingsVictim, '{"leaked":true}\n');
      const symSettingsPath = path.join(stack.tmpDir, 'sym-settings.json');
      fs.symlinkSync(settingsVictim, symSettingsPath);

      const symStore = new RuntimeSettingsStore(symSettingsPath);
      assert.deepEqual(symStore.readAll(), {}, 'readAll must not follow symlinked settings file');
      for (const replace of [false, true]) {
        assert.throws(
          () => symStore.setPatch({ theme: 'dark' }, replace),
          (err: unknown) => (err as { status?: number; code?: string }).status === 403 && (err as { code?: string }).code === 'FORBIDDEN',
        );
      }
      assert.equal(fs.readFileSync(settingsVictim, 'utf8'), '{"leaked":true}\n');
      assert.equal(fs.lstatSync(symSettingsPath).isSymbolicLink(), true);

      // 5. RuntimeSettingsStore: symlink parent directory rejected
      const outsideSettingsDir = path.join(stack.tmpDir, 'outside-settings-dir');
      fs.mkdirSync(outsideSettingsDir, { recursive: true });
      const symSettingsDir = path.join(stack.tmpDir, 'sym-settings-dir');
      fs.symlinkSync(outsideSettingsDir, symSettingsDir);

      const symParentStore = new RuntimeSettingsStore(path.join(symSettingsDir, 'settings.json'));
      assert.throws(
        () => symParentStore.setPatch({ theme: 'dark' }),
        (err: unknown) => (err as { status?: number; code?: string }).status === 403 && (err as { code?: string }).code === 'FORBIDDEN',
      );
      assert.deepEqual(fs.readdirSync(outsideSettingsDir), []);

      // 6. RuntimeSettingsStore: normal atomic write produces regular 0o600 file with zero leftover .tmp
      const normalDir = path.join(stack.tmpDir, 'normal-settings');
      const normalFile = path.join(normalDir, 'settings.json');
      const normalStore = new RuntimeSettingsStore(normalFile);
      const saved = normalStore.setPatch({ uiDensity: 'compact' });
      assert.equal(saved.uiDensity, 'compact');
      assert.equal(fs.lstatSync(normalFile).mode & 0o777, 0o600);
      assert.deepEqual(fs.readdirSync(normalDir).filter((f) => f.endsWith('.tmp')), []);
    } finally {
      await stack.cleanup();
    }
  });

  it('NB6: IssuesStore.getIssueDetail skips stmtIssueReplies and fetchActorReceiptMap when repliesMode==="none" or repliesLimit===0', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3684-nb6-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const writer = openKernelDb(dbPath);
    const ro = new GatewayRoStore({ dbPath, tracesDir });

    try {
      const baseTs = 1_750_000_000_000;
      writer.inTransaction(() => {
        const insActor = writer.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'gemini-4-neon', '.', -1, 0, ?)`,
        );
        insActor.run('root', 'root', 'Root', null, null, 'idle', baseTs);
        insActor.run('worker1', 'worker', 'Worker 1', 'root', null, 'idle', baseTs);

        writer.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          'I3684',
          3684,
          'Skip reply queries issue',
          'Body',
          'doing',
          1,
          'worker1',
          null,
          baseTs,
          baseTs,
          JSON.stringify({
            ownerReplies: 1,
            replies: [{ id: 'meta-r1', text: 'archived reply', at: baseTs }],
          }),
        );

        writer.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run('I685', 685, 'Zero replies issue', 'Body', 'doing', 2, 'worker1', null, baseTs, baseTs, '{}');

        writer.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run('I686', 686, 'Closed issue with replies', 'Body', 'done', 2, 'worker1', null, baseTs, baseTs, '{}');

        const insInbox = writer.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, ?)`,
        );
        for (let i = 1; i <= 5; i += 1) {
          const isOwner = i % 2 === 1;
          insInbox.run(
            isOwner ? 'worker1' : 'user',
            isOwner ? 'user' : 'worker1',
            isOwner ? 'issue_say' : 'report',
            'I3684',
            JSON.stringify({ text: `live-${i}` }),
            baseTs + i * 1000,
            baseTs + i * 1000,
            baseTs + i * 1000,
          );
        }
        insInbox.run(
          'worker1',
          'user',
          'issue_say',
          'I686',
          JSON.stringify({ text: 'closed-live-1' }),
          baseTs + 9000,
          baseTs + 9000,
          baseTs + 9000,
        );
      });

      // Instrument IssuesStore.stmtIssueReplies.all and ro.db.prepare to count reply & actor-receipt queries
      const issuesStoreInternal = (ro as unknown as {
        issuesStore: {
          stmtIssueReplies: { all: (...args: unknown[]) => unknown[] };
          stmtIssueReplyCounts: { get: (...args: unknown[]) => unknown };
        };
      }).issuesStore;
      let replyRowsQueryCount = 0;
      let replyCountsQueryCount = 0;
      let actorReceiptQueryCount = 0;

      const origRepliesAll = issuesStoreInternal.stmtIssueReplies.all.bind(issuesStoreInternal.stmtIssueReplies);
      issuesStoreInternal.stmtIssueReplies.all = (...args: unknown[]) => {
        replyRowsQueryCount += 1;
        return origRepliesAll(...args);
      };
      const origCountsGet = issuesStoreInternal.stmtIssueReplyCounts.get.bind(issuesStoreInternal.stmtIssueReplyCounts);
      issuesStoreInternal.stmtIssueReplyCounts.get = (...args: unknown[]) => {
        replyCountsQueryCount += 1;
        return origCountsGet(...args);
      };
      const origPrepare = ro.db.prepare.bind(ro.db);
      ro.db.prepare = ((sql: string) => {
        if (sql.includes('SELECT id, name, status, updated_at FROM actors WHERE id IN')) {
          actorReceiptQueryCount += 1;
        }
        return origPrepare(sql);
      }) as typeof ro.db.prepare;

      // 1. Open issue with repliesMode: 'none' -> 0 stmtIssueReplies queries, only 1 actor-receipt lookup (latestReceipt)
      const dNone = ro.getIssueDetail('I3684', { repliesMode: 'none' });
      assert.ok(dNone);
      assert.equal(dNone.replies.length, 0);
      assert.equal(dNone.repliesTotal, 6); // 1 meta reply + 5 live replies
      assert.equal(dNone.repliesTruncated, true);
      assert.equal(dNone.ownerReplies, 4); // 1 base + 3 live owner replies (1, 3, 5)
      assert.equal(replyCountsQueryCount, 1);
      assert.equal(replyRowsQueryCount, 0, 'stmtIssueReplies must be skipped when repliesMode === "none"');
      assert.equal(actorReceiptQueryCount, 1, 'only latestReceipt actor lookup should run, not reply fetchActorReceiptMap');

      // 2. Open issue with repliesLimit: 0 -> 0 stmtIssueReplies queries, only 1 actor-receipt lookup (latestReceipt)
      actorReceiptQueryCount = 0;
      const dZero = ro.getIssueDetail('I3684', { repliesLimit: 0 });
      assert.ok(dZero);
      assert.equal(dZero.replies.length, 0);
      assert.equal(dZero.repliesTotal, 6);
      assert.equal(dZero.repliesTruncated, true);
      assert.equal(dZero.ownerReplies, 4);
      assert.equal(replyCountsQueryCount, 2);
      assert.equal(replyRowsQueryCount, 0, 'stmtIssueReplies must be skipped when repliesLimit === 0');
      assert.equal(actorReceiptQueryCount, 1, 'only latestReceipt actor lookup should run when repliesLimit === 0');

      // 3. Closed issue (no latestReceipt lookup) proves 0 stmtIssueReplies AND 0 fetchActorReceiptMap queries
      actorReceiptQueryCount = 0;
      const dClosedNone = ro.getIssueDetail('I686', { repliesMode: 'none' });
      assert.ok(dClosedNone);
      assert.equal(dClosedNone.replies.length, 0);
      assert.equal(dClosedNone.repliesTotal, 1);
      assert.equal(dClosedNone.repliesTruncated, true);
      assert.equal(dClosedNone.ownerReplies, 1);
      assert.equal(replyRowsQueryCount, 0);
      assert.equal(actorReceiptQueryCount, 0, 'fetchActorReceiptMap must be skipped when repliesMode === "none"');

      const dClosedZero = ro.getIssueDetail('I686', { repliesLimit: 0 });
      assert.ok(dClosedZero);
      assert.equal(dClosedZero.replies.length, 0);
      assert.equal(dClosedZero.repliesTotal, 1);
      assert.equal(dClosedZero.repliesTruncated, true);
      assert.equal(dClosedZero.ownerReplies, 1);
      assert.equal(replyRowsQueryCount, 0);
      assert.equal(actorReceiptQueryCount, 0, 'fetchActorReceiptMap must be skipped when repliesLimit === 0');

      // 4. Zero-reply issue with repliesMode: 'none' -> repliesTruncated is not true
      const dEmpty = ro.getIssueDetail('I685', { repliesMode: 'none' });
      assert.ok(dEmpty);
      assert.equal(dEmpty.replies.length, 0);
      assert.equal(dEmpty.repliesTotal, 0);
      assert.equal(dEmpty.repliesTruncated, undefined);
      assert.equal(dEmpty.ownerReplies, 0);
      assert.equal(replyRowsQueryCount, 0);

      // 5. Default mode DOES execute stmtIssueReplies and fetchActorReceiptMap and returns all replies
      actorReceiptQueryCount = 0;
      const dClosedFull = ro.getIssueDetail('I686');
      assert.ok(dClosedFull);
      assert.equal(dClosedFull.replies.length, 1);
      assert.equal(dClosedFull.repliesTotal, 1);
      assert.equal(dClosedFull.ownerReplies, 1);
      assert.equal(replyRowsQueryCount, 1);
      assert.equal(actorReceiptQueryCount, 1);

      actorReceiptQueryCount = 0;
      const dFull = ro.getIssueDetail('I3684');
      assert.ok(dFull);
      assert.equal(dFull.replies.length, 6);
      assert.equal(dFull.repliesTotal, 6);
      assert.equal(dFull.ownerReplies, 4);
      assert.equal(replyRowsQueryCount, 2);
      assert.equal(actorReceiptQueryCount, 2, 'full mode executes both reply fetchActorReceiptMap and latestReceipt lookup');
    } finally {
      ro.close();
      writer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('NB7 (Gateway): PATCH /api/agents/:id requires owner session for root actor (literal "root" & custom root ID) while allowing editors to rename non-root actors', async () => {
    const stack = await createTestStack({ htmlFilename: 'page.html', seedIssueI100: false, maxBodyBytes: 64 * 1024, rootId: 'agent-root' });
    try {
      // Editor CANNOT rename root (either literal 'root' or custom root actor ID) -> 403
      for (const target of ['root', 'agent-root']) {
        const res = await fetch(`${stack.baseUrl}/api/agents/${target}`, {
          method: 'PATCH',
          headers: { ...stack.editorAuth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Hijacked Root' }),
        });
        assert.equal(res.status, 403, `Editor must not PATCH ${target}`);
        const body = (await res.json()) as { code: string };
        assert.equal(body.code, 'FORBIDDEN');
      }

      // Root actor name remains unchanged
      const rootAfterDenied = await fetch(`${stack.baseUrl}/api/agents/agent-root`, { headers: stack.ownerAuth });
      assert.equal(rootAfterDenied.status, 200);
      assert.equal(((await rootAfterDenied.json()) as { agent: { name: string } }).agent.name, 'Root');

      // Editor CANNOT rename non-root worker either -> 403 (F-02)
      const editorWorkerPatch = await fetch(`${stack.baseUrl}/api/agents/worker-1`, {
        method: 'PATCH',
        headers: { ...stack.editorAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed Worker 1' }),
      });
      assert.equal(editorWorkerPatch.status, 403);

      // Owner CAN rename non-root worker
      const ownerWorkerPatch = await fetch(`${stack.baseUrl}/api/agents/worker-1`, {
        method: 'PATCH',
        headers: { ...stack.ownerAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed Worker 1' }),
      });
      assert.equal(ownerWorkerPatch.status, 200);

      // Owner CAN rename root actor
      const ownerRootPatch = await fetch(`${stack.baseUrl}/api/agents/agent-root`, {
        method: 'PATCH',
        headers: { ...stack.ownerAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed Root' }),
      });
      assert.equal(ownerRootPatch.status, 200);
      const rootAfterOwner = await fetch(`${stack.baseUrl}/api/agents/agent-root`, { headers: stack.ownerAuth });
      assert.equal(((await rootAfterOwner.json()) as { agent: { name: string } }).agent.name, 'Renamed Root');
    } finally {
      await stack.cleanup();
    }
  });
});

const OWNER_PASS = 'owner-secret-i3789-3790-3791';
const EDITOR_TOK = 'editor-token-i3789-3790-3791';

interface SecurityStack {
  tmpDir: string;
  workDir: string;
  hostOutsideDir: string;
  hostSecretFile: string;
  htmlFile: string;
  issueHtmlFile: string;
  settingsPath: string;
  providerKeysPath: string;
  db: KernelDb;
  kernel: KernelServer;
  client: KernelClient;
  gateway: GatewayServer;
  baseUrl: string;
  ownerHeaders: Record<string, string>;
  editorHeaders: Record<string, string>;
  cleanup: () => Promise<void>;
}

async function createSecurityStack(opts?: {
  explicitWorkFileRoots?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<SecurityStack> {
  let hostOutsideDir = '';
  let hostSecretFile = '';
  let htmlFile = '';
  let issueHtmlFile = '';
  let providerKeysPath = '';

  const stack = await startGatewayStack({
    prefix: 'leaf-gw-sec-i3789-',
    createWorkDir: true,
    seed: (db, paths) => {
      hostOutsideDir = path.join(paths.tmpDir, 'host-outside');
      fs.mkdirSync(hostOutsideDir, { recursive: true });
      hostSecretFile = path.join(hostOutsideDir, 'host-secret.txt');
      fs.writeFileSync(hostSecretFile, 'TOP_SECRET_HOST_CONTENT_I3790\n');
      htmlFile = path.join(paths.workDir, 'report.html');
      fs.writeFileSync(htmlFile, '<!doctype html><html><body>Report</body></html>\n');
      issueHtmlFile = path.join(paths.workDir, 'issue-deliv.html');
      fs.writeFileSync(issueHtmlFile, '<!doctype html><html><body>Issue Form</body></html>\n');
      providerKeysPath = path.join(paths.tmpDir, 'provider-keys.json');
      fs.writeFileSync(
        providerKeysPath,
        JSON.stringify(
          {
            version: 2,
            defaultProvider: 'openai',
            providers: {
              openai: { apiKey: 'sk-owner-openai-1234567890' },
              anthropic: { apiKey: 'sk-ant-' + 'owner-1234567890' },
            },
            staged: {
              stg_owner_1: {
                provider: 'gemini',
                apiKey: 'AI' + 'zaSyOwnerStagedKey1234567890',
                createdAt: Date.now(),
              },
            },
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      const now = Date.now();
      db.inTransaction(() => {
        const upsert = db.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        upsert.run('root', 'root', 'Master', null, null, 'idle', 'openai/gpt-5', paths.workDir, -1, 0, now);
        upsert.run('proj-1', 'worker', 'Proj1', 'root', null, 'idle', 'openai/gpt-5', paths.workDir, -1, 0, now);
        upsert.run('worker-1', 'worker', 'Worker1', 'proj-1', 'proj-1', 'idle', 'openai/gpt-5', paths.workDir, -1, 0, now);
        upsert.run('worker-2', 'worker', 'Worker2', 'proj-1', 'proj-1', 'idle', 'openai/gpt-5', paths.workDir, -1, 0, now);

        db.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'msg-deliv-1',
            'worker-1',
            'assistant',
            'message',
            `Deliverable [[${htmlFile}]]`,
            now - 1000,
            JSON.stringify({ to: 'user', kind: 'report' }),
          );
      });
    },
    gatewayOptions: (paths) => ({
      policyFilePath: path.join(paths.tmpDir, 'policy.json'),
      providerKeysPath: path.join(paths.tmpDir, 'provider-keys.json'),
      ...(opts?.explicitWorkFileRoots === false ? { workFileRoots: undefined } : {}),
      requireAuth: true,
      authPassphrase: OWNER_PASS,
      editorToken: EDITOR_TOK,
      trustProxy: 'loopback',
      ssePollMs: 50,
      sseHeartbeatMs: 5000,
      ...(opts?.env ? { env: opts.env } : {}),
    }),
  });
  const client = new KernelClient(stack.socketPath);
  await client.connect();

  return {
    ...stack,
    hostOutsideDir,
    hostSecretFile,
    htmlFile,
    issueHtmlFile,
    providerKeysPath,
    client,
    ownerHeaders: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWNER_PASS}` },
    editorHeaders: { 'Content-Type': 'application/json', Authorization: `Bearer ${EDITOR_TOK}` },
    cleanup: async () => {
      await client.close();
      await stack.cleanup();
    },
  };
}

describe('Gateway auth, role isolation, settings, and rate-limit hardening', () => {
  it('blocks editor impersonation on /api/say, /api/issues/:id/{say,read,unread}, and deliverable page/reply', async () => {
    const stack = await createSecurityStack();
    try {
      // Seed an agent-assigned issue with an embedded deliverable and an open needsReply owner_request
      await stack.client.request({
        op: 'issue.create',
        issue: {
          id: 'I-req-1',
          num: 801,
          title: 'Agent-assigned issue with open Owner request',
          body: `Please review [[${stack.issueHtmlFile}]]`,
          assigneeId: 'worker-1',
          projectId: 'proj-1',
          createdBy: 'worker-1',
        },
      });
      const ask = await stack.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'worker-1',
          kind: 'issue_say',
          refId: 'I-req-1',
          needsReply: true,
          payload: { text: 'Owner, approve prod cutover?' },
        },
      });

      const countInbox = () =>
        (stack.db.raw.prepare('SELECT COUNT(*) AS cnt FROM inbox').get() as { cnt: number }).cnt;
      const countOpenReqs = (issueId: string) =>
        (
          stack.db.raw
            .prepare('SELECT COUNT(*) AS cnt FROM owner_requests WHERE issue_id = ? AND resolved_at IS NULL')
            .get(issueId) as { cnt: number }
        ).cnt;
      const inboxCountBefore = countInbox();
      assert.equal(countOpenReqs('I-req-1'), 1);

      // 1. Editor POST /api/say (direct & with resolveRequests) -> 403 FORBIDDEN
      const edSay = await fetchJson(`${stack.baseUrl}/api/say`, {
        method: 'POST',
        headers: stack.editorHeaders,
        body: JSON.stringify({
          to: 'root',
          about: 'I-req-1',
          text: 'Impersonating Owner to root',
          resolveRequests: [{ issueId: 'I-req-1', requestRef: 'Q1', reason: 'answered' }],
        }),
      });
      assert.equal(edSay.status, 403);
      assert.equal(edSay.body.code, 'FORBIDDEN');

      // 2. Editor POST /api/issues/:id/say (with resolveRequests & seenSeq) -> 403 FORBIDDEN
      const edIssueSay = await fetchJson(`${stack.baseUrl}/api/issues/I-req-1/say`, {
        method: 'POST',
        headers: stack.editorHeaders,
        body: JSON.stringify({
          text: 'Fake Owner approval reply',
          seenSeq: ask.inboxSeq,
          resolveRequests: [{ issueId: 'I-req-1', requestRef: 'Q1', reason: 'answered' }],
        }),
      });
      assert.equal(edIssueSay.status, 403);
      assert.equal(edIssueSay.body.code, 'FORBIDDEN');

      // 3. Editor POST /api/deliverables/.../page/reply (issue-body & normal deliverable) -> 403 FORBIDDEN
      for (const file of [stack.issueHtmlFile, stack.htmlFile]) {
        const edPageReply = await fetchJson(
          `${stack.baseUrl}/api/deliverables/${encodeURIComponent(file)}/1/page/reply`,
          {
            method: 'POST',
            headers: stack.editorHeaders,
            body: JSON.stringify({ text: 'Fake Owner deliverable reply' }),
          },
        );
        assert.equal(edPageReply.status, 403, `Expected 403 on page/reply for ${file}`);
        assert.equal(edPageReply.body.code, 'FORBIDDEN');
      }

      // 4. Editor POST /api/issues/:id/read and /unread -> 403 FORBIDDEN
      for (const [endpoint, payload] of [
        ['/api/issues/I-req-1/read', { lastReadSeq: ask.inboxSeq, starred: true }],
        ['/api/issues/I-req-1/unread', {}],
      ] as const) {
        const res = await fetchJson(`${stack.baseUrl}${endpoint}`, {
          method: 'POST',
          headers: stack.editorHeaders,
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 403, `Expected 403 for editor on ${endpoint}, got ${res.status}`);
        assert.equal(res.body.code, 'FORBIDDEN');
      }

      // Verify zero side effects: no new inbox messages, request still open, inbox row still unseen, owner_issue_state untouched
      assert.equal(countInbox(), inboxCountBefore);
      assert.equal(countOpenReqs('I-req-1'), 1);
      const inboxRow = stack.db.raw
        .prepare('SELECT console_seen_at FROM inbox WHERE seq = ?')
        .get(ask.inboxSeq) as { console_seen_at: number | null };
      assert.equal(inboxRow.console_seen_at, null);
      const ownerState = stack.db.raw
        .prepare('SELECT * FROM owner_issue_state WHERE issue_id = ?')
        .get('I-req-1');
      assert.equal(ownerState, undefined);
      const issueRow = stack.db.raw
        .prepare('SELECT owner_signal, defer_until FROM issues WHERE id = ?')
        .get('I-req-1') as { owner_signal: string | null; defer_until: number | null };
      assert.equal(issueRow.owner_signal, 'needs_decision');
      assert.equal(issueRow.defer_until, null);

      // Owner can still legitimately reply and resolve
      const ownerSay = await fetchJson(`${stack.baseUrl}/api/issues/I-req-1/say`, {
        method: 'POST',
        headers: stack.ownerHeaders,
        body: JSON.stringify({ text: 'Owner approved', seenSeq: ask.inboxSeq }),
      });
      assert.equal(ownerSay.status, 200);
      assert.equal(countOpenReqs('I-req-1'), 0);
    } finally {
      await stack.cleanup();
    }
  });

  it('blocks editor PUT/close/reopen bypasses on issues with open or scheduled requests', async () => {
    const stack = await createSecurityStack();
    try {
      // B. Agent-assigned issue with open delivered owner_request (Condition B & close bypass)
      await stack.client.request({
        op: 'issue.create',
        issue: {
          id: 'I-req-agent',
          num: 812,
          title: 'Agent-assigned with open owner request',
          assigneeId: 'worker-1',
          projectId: 'proj-1',
        },
      });
      await stack.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'worker-1',
          kind: 'issue_say',
          refId: 'I-req-agent',
          needsReply: true,
          payload: { text: 'Need decision on rollout' },
        },
      });
      for (const req of [
        { method: 'PUT', path: '/api/issues/I-req-agent', body: { assigneeId: 'worker-2' } },
        { method: 'PUT', path: '/api/issues/I-req-agent', body: { ownerSignal: 'quiet' } },
        { method: 'POST', path: '/api/issues/I-req-agent/close', body: { summary: 'stealth close' } },
      ]) {
        const res = await fetchJson(`${stack.baseUrl}${req.path}`, {
          method: req.method,
          headers: stack.editorHeaders,
          body: JSON.stringify(req.body),
        });
        assert.equal(res.status, 403);
        assert.equal(res.body.code, 'FORBIDDEN');
      }
      const openReqB = stack.db.raw
        .prepare('SELECT COUNT(*) AS cnt FROM owner_requests WHERE issue_id = ? AND resolved_at IS NULL')
        .get('I-req-agent') as { cnt: number };
      assert.equal(openReqB.cnt, 1, 'Open owner_request must remain unresolved');

      // C. Agent-assigned issue with future-scheduled undrained owner_request
      await stack.client.request({
        op: 'issue.create',
        issue: {
          id: 'I-sched-agent',
          num: 813,
          title: 'Agent-assigned with scheduled owner request',
          assigneeId: 'worker-1',
          projectId: 'proj-1',
        },
      });
      await stack.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'worker-1',
          kind: 'issue_say',
          refId: 'I-sched-agent',
          needsReply: true,
          deliverAt: Date.now() + 60_000,
          payload: { text: 'Scheduled check-in question' },
        },
      });
      const edCloseSched = await fetchJson(`${stack.baseUrl}/api/issues/I-sched-agent/close`, {
        method: 'POST',
        headers: stack.editorHeaders,
        body: JSON.stringify({ summary: 'kill scheduled ask' }),
      });
      assert.equal(edCloseSched.status, 403);
      const openReqC = stack.db.raw
        .prepare('SELECT COUNT(*) AS cnt FROM owner_requests WHERE issue_id = ? AND resolved_at IS NULL')
        .get('I-sched-agent') as { cnt: number };
      assert.equal(openReqC.cnt, 1, 'Scheduled owner_request must remain unresolved');

      // D. Positive control: normal non-protected agent-assigned issue CAN still be edited/closed by editor
      await stack.client.request({
        op: 'issue.create',
        issue: {
          id: 'I-normal-ed',
          num: 815,
          title: 'Normal worker task',
          assigneeId: 'worker-1',
          projectId: 'proj-1',
        },
      });
      const edEditNormal = await fetchJson(`${stack.baseUrl}/api/issues/I-normal-ed`, {
        method: 'PUT',
        headers: stack.editorHeaders,
        body: JSON.stringify({ title: 'Updated by editor' }),
      });
      assert.equal(edEditNormal.status, 200);
      const edCloseNormal = await fetchJson(`${stack.baseUrl}/api/issues/I-normal-ed/close`, {
        method: 'POST',
        headers: stack.editorHeaders,
        body: JSON.stringify({ summary: 'Done by editor' }),
      });
      assert.equal(edCloseNormal.status, 200);
    } finally {
      await stack.cleanup();
    }
  });

  it('blocks editor from mutating workspaceDir, model.*, clearDefaultModel, worker, and provider credential slot keys via /api/settings', async () => {
    // Do NOT pass explicit workFileRoots so settings.workspaceDir would dynamically expand GatewayConfig.workFileRoots
    const stack = await createSecurityStack({ explicitWorkFileRoots: false });
    const siblingTmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-ws-i3790-'));
    try {
      const probeNewDir = path.join(siblingTmpBase, 'editor-created-dir');
      const providerKeysBefore = fs.readFileSync(stack.providerKeysPath, 'utf8');
      const rootBefore = stack.gateway.store.getAgent('root');
      const projBefore = stack.gateway.store.getAgent('proj-1');
      assert.equal(rootBefore?.model, 'openai/gpt-5');
      assert.equal(rootBefore?.work_dir, stack.workDir);
      assert.equal(projBefore?.model, 'openai/gpt-5');

      const forbiddenPayloads: Array<{ method: 'POST' | 'PUT'; body: Record<string, unknown>; label: string }> = [
        { method: 'POST', body: { key: 'workspaceDir', value: stack.hostOutsideDir }, label: 'POST workspaceDir existing' },
        { method: 'PUT', body: { settings: { dailyBudgetCents: null } }, label: 'clear workspace daily budget' },
        { method: 'POST', body: { key: 'monthlyBudgetCents', value: 20 }, label: 'set workspace monthly budget' },
        { method: 'PUT', body: { workspaceDir: probeNewDir }, label: 'PUT workspaceDir new' },
        { method: 'POST', body: { key: 'workspaceDir', scope: 'root', value: stack.hostOutsideDir }, label: 'scoped workspaceDir' },
        { method: 'POST', body: { key: 'model.root', value: 'anthropic/claude-sonnet-4-5' }, label: 'POST model.root' },
        { method: 'PUT', body: { settings: { 'model.project': 'anthropic/claude-sonnet-4-5' } }, label: 'PUT model.project' },
        { method: 'PUT', body: { 'model.worker': 'anthropic/claude-sonnet-4-5' }, label: 'PUT model.worker' },
        { method: 'PUT', body: { clearDefaultModel: true }, label: 'PUT clearDefaultModel' },
        { method: 'POST', body: { key: 'worker', value: 'anthropic/claude-sonnet-4-5' }, label: 'POST worker' },
        { method: 'PUT', body: { activeProviderKind: 'anthropic' }, label: 'PUT activeProviderKind' },
        { method: 'PUT', body: { defaultProvider: 'anthropic' }, label: 'PUT defaultProvider' },
        { method: 'POST', body: { key: 'providerKind', value: 'anthropic' }, label: 'POST providerKind' },
        { method: 'PUT', body: { providerKeyStagingId: 'stg_owner_1', activeProviderKind: 'gemini' }, label: 'PUT providerKeyStagingId' },
        { method: 'POST', body: { key: 'providerKeyStagingId', value: 'stg_owner_1' }, label: 'POST providerKeyStagingId' },
        { method: 'PUT', body: { onboardingCompleted: true }, label: 'PUT onboardingCompleted' },
      ];

      for (const tc of forbiddenPayloads) {
        const res = await fetchJson(`${stack.baseUrl}/api/settings`, {
          method: tc.method,
          headers: stack.editorHeaders,
          body: JSON.stringify(tc.body),
        });
        assert.equal(res.status, 403, `Expected 403 for editor ${tc.label}, got ${res.status}`);
        assert.equal(res.body.code, 'FORBIDDEN');
      }

      // Verify zero side effects on disk, actors, provider-keys.json, and host file access
      assert.equal(fs.existsSync(probeNewDir), false, 'Editor must not trigger host mkdirSync via workspaceDir');
      assert.equal(fs.readFileSync(stack.providerKeysPath, 'utf8'), providerKeysBefore, 'provider-keys.json must remain untouched');
      assert.equal(stack.gateway.store.getAgent('root')?.model, 'openai/gpt-5');
      assert.equal(stack.gateway.store.getAgent('root')?.work_dir, stack.workDir);
      assert.equal(stack.gateway.store.getAgent('proj-1')?.model, 'openai/gpt-5');

      const hostRead = await fetchJson(
        `${stack.baseUrl}/api/work-file?path=${encodeURIComponent(stack.hostSecretFile)}`,
        { headers: { Authorization: `Bearer ${EDITOR_TOK}` } },
      );
      assert.notEqual(hostRead.status, 200, 'Editor must not expand workFileRoots to read hostOutsideDir');

      // Positive control: editor can still write allowlisted top-level UI settings (`theme` / `uiPrefs`), while unallowlisted keys are 403 (F-04)
      const editorUi = await fetchJson(`${stack.baseUrl}/api/settings`, {
        method: 'POST',
        headers: stack.editorHeaders,
        body: JSON.stringify({ key: 'theme', value: 'dark' }),
      });
      assert.equal(editorUi.status, 200);
      const editorLegacyCustomUi = await fetchJson(`${stack.baseUrl}/api/settings`, {
        method: 'POST',
        headers: stack.editorHeaders,
        body: JSON.stringify({ key: 'ui.theme', value: 'midnight' }),
      });
      assert.equal(editorLegacyCustomUi.status, 403);

      // Positive control: owner CAN update workspaceDir, model.root, and activeProviderKind
      const ownerUpdate = await fetchJson(`${stack.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: stack.ownerHeaders,
        body: JSON.stringify({
          workspaceDir: probeNewDir,
          'model.root': 'anthropic/claude-sonnet-4-5',
          activeProviderKind: 'anthropic',
        }),
      });
      assert.equal(ownerUpdate.status, 200);
      assert.equal(fs.existsSync(probeNewDir), true);
      assert.equal(stack.gateway.store.getAgent('root')?.model, 'anthropic/claude-sonnet-4-5');
      const updatedKeys = JSON.parse(fs.readFileSync(stack.providerKeysPath, 'utf8')) as { defaultProvider: string };
      assert.equal(updatedKeys.defaultProvider, 'anthropic');
    } finally {
      fs.rmSync(siblingTmpBase, { recursive: true, force: true });
      await stack.cleanup();
    }
  });

  it('enforces unified per-IP rate limiting in GatewayAuth.inspect across 4 auth headers, GET/POST /api/session, /healthz, and protected routes', async () => {
    const stack = await createSecurityStack({
      env: {
        LEAF_LOGIN_MAX_FAILURES: '3',
        LEAF_LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
      },
    });
    try {
      // 1. Single GET /api/session carrying 3 wrong guesses + 4th header with REAL passphrase -> trips limit on 4th candidate -> 429 RATE_LIMITED!
      const fourHeaderBurst = await fetchJson(`${stack.baseUrl}/api/session`, {
        headers: {
          'X-Forwarded-For': '198.51.100.101',
          Authorization: 'Bearer wrong-guess-1',
          'X-Leaf-Token': 'wrong-guess-2',
          'X-Session-Key': 'wrong-guess-3',
          'X-Token': OWNER_PASS,
        },
      });
      assert.equal(fourHeaderBurst.status, 429);
      assert.equal(fourHeaderBurst.body.code, 'RATE_LIMITED');
      assert.ok(Number(fourHeaderBurst.headers.get('retry-after')) >= 1);

      // 2. Same locked-out IP cannot authenticate via GET /api/session, POST /api/session, GET /healthz, or GET /api/issues even with REAL passphrase
      const lockedGetSession = await fetchJson(`${stack.baseUrl}/api/session`, {
        headers: { 'X-Forwarded-For': '198.51.100.101', Authorization: `Bearer ${OWNER_PASS}` },
      });
      assert.equal(lockedGetSession.status, 429);
      assert.equal(lockedGetSession.body.code, 'RATE_LIMITED');

      const lockedPostSession = await fetchJson(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.101' },
        body: JSON.stringify({ passphrase: OWNER_PASS }),
      });
      assert.equal(lockedPostSession.status, 429);
      assert.equal(lockedPostSession.body.code, 'RATE_LIMITED');

      const lockedProtected = await fetchJson(`${stack.baseUrl}/api/issues`, {
        headers: { 'X-Forwarded-For': '198.51.100.101', 'X-Leaf-Token': OWNER_PASS },
      });
      assert.equal(lockedProtected.status, 429);
      assert.equal(lockedProtected.body.code, 'RATE_LIMITED');
      assert.ok(Number(lockedProtected.headers.get('retry-after')) >= 1);

      const lockedHealthz = await fetchJson(`${stack.baseUrl}/healthz`, {
        headers: { 'X-Forwarded-For': '198.51.100.101', Authorization: `Bearer ${OWNER_PASS}` },
      });
      assert.equal(lockedHealthz.status, 429);
      assert.equal(lockedHealthz.body.code, 'RATE_LIMITED');

      // Anonymous GET /api/session (no credentials) from locked IP still renders sign-in state without oracle leak
      const anonSession = await fetchJson(`${stack.baseUrl}/api/session`, {
        headers: { 'X-Forwarded-For': '198.51.100.101' },
      });
      assert.equal(anonSession.status, 200);
      assert.equal(anonSession.body.signedIn, false);

      // 3. Cross-route unified bucket for a second attacker IP: POST /api/session + GET /api/session + GET /api/agents -> 4th attempt returns 429
      const ipB = '198.51.100.102';
      const b1 = await fetchJson(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ipB },
        body: JSON.stringify({ passphrase: 'bad-1' }),
      });
      assert.equal(b1.status, 401);

      const b2 = await fetchJson(`${stack.baseUrl}/api/session`, {
        headers: { 'X-Forwarded-For': ipB, 'X-Leaf-Token': 'bad-2' },
      });
      assert.equal(b2.status, 200);
      assert.equal(b2.body.signedIn, false);

      const b3 = await fetchJson(`${stack.baseUrl}/api/agents`, {
        headers: { 'X-Forwarded-For': ipB, 'X-Session-Key': 'bad-3' },
      });
      assert.equal(b3.status, 401);

      const b4 = await fetchJson(`${stack.baseUrl}/api/agents`, {
        headers: { 'X-Forwarded-For': ipB, Authorization: `Bearer ${EDITOR_TOK}` },
      });
      assert.equal(b4.status, 429);
      assert.equal(b4.body.code, 'RATE_LIMITED');

      // 4. Legitimate Owner from a distinct client IP is completely unaffected and can sign in cleanly
      const ownerIp = '203.0.113.55';
      const ownerSession = await fetchJson(`${stack.baseUrl}/api/session`, {
        headers: { 'X-Forwarded-For': ownerIp, Authorization: `Bearer ${OWNER_PASS}` },
      });
      assert.equal(ownerSession.status, 200);
      assert.equal(ownerSession.body.signedIn, true);
      assert.equal(ownerSession.body.role, 'owner');
    } finally {
      await stack.cleanup();
    }
  });
});

const OWNER_PASSPHRASE = 'owner-passphrase-i4079-test';
const EDITOR_TOKEN = 'editor-token-i4079-test';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe('POST /api/timers/inbox:<seq>/cancel enforces owner-only auth and listed-timer membership', () => {
  it('blocks anonymous (401) and editor (403), rejects non-timer inbox rows, and cancels only genuine scheduled alarms', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-i4079-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const kernelDb: KernelDb = openKernelDb(dbPath);
    const kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    const kc = new KernelClient(socketPath);
    await kc.connect();

    await kc.request({
      op: 'actor.upsert',
      actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'openai/gpt-4o' },
    });
    await kc.request({
      op: 'actor.upsert',
      actor: { id: 'agent2', kind: 'worker', name: 'Worker', parentId: 'agent1', status: 'idle' },
    });

    // 1. Ordinary immediate actor message (NOT a timer)
    const msgPost = (await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'agent2',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'ordinary worker message' },
      },
    })) as { seq?: number; inboxSeq?: number };
    const ordinarySeq = Number(msgPost.inboxSeq ?? msgPost.seq);
    assert.ok(Number.isSafeInteger(ordinarySeq) && ordinarySeq > 0);

    // 2. Pending user-facing message / owner request row (NOT a timer)
    const ownerReqPost = (await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'owner approval needed', ownerRequest: { id: 'req-1' } },
      },
    })) as { seq?: number; inboxSeq?: number };
    const ownerReqSeq = Number(ownerReqPost.inboxSeq ?? ownerReqPost.seq);
    assert.ok(Number.isSafeInteger(ownerReqSeq) && ownerReqSeq > 0);

    // 3. Genuine future scheduled alarm (IS a timer)
    const alarmDeliverAt = Date.now() + 600_000;
    const alarmPost = (await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'agent2',
        senderId: 'agent1',
        kind: 'alarm',
        deliverAt: alarmDeliverAt,
        payload: { text: 'scheduled alarm check' },
      },
    })) as { seq?: number; inboxSeq?: number };
    const alarmSeq = Number(alarmPost.inboxSeq ?? alarmPost.seq);
    assert.ok(Number.isSafeInteger(alarmSeq) && alarmSeq > 0);

    const gw: GatewayServer = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir: path.join(tmpDir, 'traces'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      settingsPath: path.join(tmpDir, 'settings.json'),
      socketPath,
      requireAuth: true,
      authPassphrase: OWNER_PASSPHRASE,
      editorToken: EDITOR_TOKEN,
    });
    cleanups.push(async () => {
      await gw.close();
      await kc.close();
      await kernel.close();
      kernelDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const baseUrl = gw.address().url;
    const editorHeaders = { Authorization: `Bearer ${EDITOR_TOKEN}` };

    // Anonymous -> 401
    const anonRes = await fetchJson(`${baseUrl}/api/timers/inbox:${alarmSeq}/cancel`, { method: 'POST' });
    assert.equal(anonRes.status, 401);

    // Editor -> 403 on real alarm AND on ordinary message
    const editorAlarmRes = await fetchJson(`${baseUrl}/api/timers/inbox:${alarmSeq}/cancel`, {
      method: 'POST',
      headers: editorHeaders,
    });
    assert.equal(editorAlarmRes.status, 403);

    const editorMsgRes = await fetchJson(`${baseUrl}/api/timers/inbox:${ordinarySeq}/cancel`, {
      method: 'POST',
      headers: editorHeaders,
    });
    assert.equal(editorMsgRes.status, 403);

    // Owner login
    const loginRes = await fetch(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: OWNER_PASSPHRASE }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    assert.ok(cookie);
    const ownerHeaders = { Cookie: cookie };

    // Owner cannot cancel malformed inbox id -> 400
    const badIdRes = await fetchJson(`${baseUrl}/api/timers/inbox:not-a-seq/cancel`, {
      method: 'POST',
      headers: ownerHeaders,
    });
    assert.equal(badIdRes.status, 400);

    // Owner cannot drain an ordinary inbox message via /api/timers/inbox:<seq>/cancel -> 404
    const cancelOrdinaryRes = await fetchJson(`${baseUrl}/api/timers/inbox:${ordinarySeq}/cancel`, {
      method: 'POST',
      headers: ownerHeaders,
    });
    assert.equal(cancelOrdinaryRes.status, 404);
    assert.equal(cancelOrdinaryRes.body.ok, false);
    const ordinaryRowAfter = kernelDb.raw
      .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
      .get(ordinarySeq) as { drained_at: number | null } | undefined;
    assert.equal(ordinaryRowAfter?.drained_at, null, 'ordinary inbox row must remain undrained');

    // Owner cannot drain a user-facing / owner_request inbox message -> 404
    const cancelOwnerReqRes = await fetchJson(`${baseUrl}/api/timers/inbox:${ownerReqSeq}/cancel`, {
      method: 'POST',
      headers: ownerHeaders,
    });
    assert.equal(cancelOwnerReqRes.status, 404);
    const ownerReqRowAfter = kernelDb.raw
      .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
      .get(ownerReqSeq) as { drained_at: number | null } | undefined;
    assert.equal(ownerReqRowAfter?.drained_at, null, 'owner_request inbox row must remain undrained');

    // Owner cannot cancel nonexistent seq -> 404
    const missingSeqRes = await fetchJson(`${baseUrl}/api/timers/inbox:999999/cancel`, {
      method: 'POST',
      headers: ownerHeaders,
    });
    assert.equal(missingSeqRes.status, 404);

    // Owner CAN cancel a genuine scheduled alarm timer -> 200
    const cancelAlarmRes = await fetchJson(`${baseUrl}/api/timers/inbox:${alarmSeq}/cancel`, {
      method: 'POST',
      headers: ownerHeaders,
    });
    assert.equal(cancelAlarmRes.status, 200, cancelAlarmRes.rawText);
    assert.equal(cancelAlarmRes.body.ok, true);

    const alarmRowAfter = kernelDb.raw
      .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
      .get(alarmSeq) as { drained_at: number | null } | undefined;
    assert.ok(typeof alarmRowAfter?.drained_at === 'number' && alarmRowAfter.drained_at > 0);

    // Re-cancelling the already drained alarm -> 404
    const cancelAlarmAgain = await fetchJson(`${baseUrl}/api/timers/inbox:${alarmSeq}/cancel`, {
      method: 'POST',
      headers: ownerHeaders,
    });
    assert.equal(cancelAlarmAgain.status, 404);
  });
});

describe('apiKeyEnv allowlist, host secret probe exfiltration guard, and SSRF hardening', () => {
  it('validateProviderApiKeyEnv rejects sensitive host/Leaf/cloud env vars and allows legitimate model provider keys', () => {
    const forbiddenNames = [
      'LEAF_AUTH_PASSPHRASE',
      'LEAF_EDITOR_TOKEN',
      'LEAF_DATA_DIR',
      'LEAF_LLM_API_KEY',
      'PI_PLUS_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
      'AWS_LLM_API_KEY',
      'GCP_PROJECT',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'AZURE_CLIENT_SECRET',
      'GITHUB_TOKEN',
      'FEISHU_APP_SECRET',
      'SSH_AUTH_SOCK',
      'NPM_TOKEN',
      'DATABASE_URL',
      'MY_SECRET_LLM_API_KEY',
      'APP_PASSPHRASE',
      'AUTH_COOKIE',
      'USER_SESSION',
      'PATH',
      'HOME',
      'ARBITRARY_ENV_VAR',
      'MY_TOKEN',
      'openai_api_key',
    ];
    for (const name of forbiddenNames) {
      const res = validateProviderApiKeyEnv(name);
      assert.equal(res.ok, false, `Expected apiKeyEnv "${name}" to be rejected`);
    }

    const allowedNames = [
      'OPENAI_API_KEY',
      'OPENAI_API_KEY_2',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'OPENROUTER_API_KEY',
      'DEEPSEEK_API_KEY',
      'MOONSHOT_API_KEY',
      'ZHIPU_API_KEY',
      'DASHSCOPE_API_KEY',
      'MINIMAX_API_KEY',
      'XAI_API_KEY',
      'MISTRAL_API_KEY',
      'GROQ_API_KEY',
      'TOGETHER_API_KEY',
      'FIREWORKS_API_KEY',
      'COHERE_API_KEY',
      'PERPLEXITY_API_KEY_2',
      'OLLAMA_API_KEY',
      'CUSTOM_LLM_API_KEY',
      'CORP_LLM_API_KEY',
      'TEAM_PROVIDER_API_KEY',
      'CUSTOM_KEY',
      'API_KEY',
    ];
    for (const name of allowedNames) {
      const res = validateProviderApiKeyEnv(name);
      assert.equal(res.ok, true, `Expected apiKeyEnv "${name}" to be allowed, got: ${res.ok ? '' : res.error}`);
    }
  });

  it('blocks sensitive apiKeyEnv and third-party host key exfiltration during probe:true while allowing legitimate probes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-i4080-env-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const providerKeysPath = path.join(tmpDir, 'provider-keys.json');
    const kernelDb = openKernelDb(dbPath);
    const kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    const kc = new KernelClient(socketPath);
    await kc.connect();
    await kc.request({
      op: 'actor.upsert',
      actor: { id: 'root', kind: 'root', name: 'Leaf', status: 'idle', model: 'gpt-4o', workDir: tmpDir },
    });

    const probeCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object') {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headers[k.toLowerCase()] = String(v);
        }
      }
      probeCalls.push({ url, headers });
      return new Response(JSON.stringify({ data: [{ id: 'gpt-4o' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const hostEnv: NodeJS.ProcessEnv = {
      HOME: tmpDir,
      LEAF_AUTH_PASSPHRASE: 'super-secret-passphrase-value',
      AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      GITHUB_TOKEN: 'ghp_' + '1234567890abcdef1234567890abcdef1234',
      OPENAI_API_KEY: 'sk-host-openai-secret-9999',
      CUSTOM_LLM_API_KEY: 'sk-host-custom-llm-8888',
    };

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir: path.join(tmpDir, 'traces'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      settingsPath: path.join(tmpDir, 'settings.json'),
      providerKeysPath,
      socketPath,
      fetchImpl: mockFetch,
      env: hostEnv,
    });
    cleanups.push(async () => {
      await gw.close();
      await kc.close();
      await kernel.close();
      kernelDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const baseUrl = gw.address().url;

    // Sign in as owner (LEAF_AUTH_PASSPHRASE in hostEnv enables auth automatically)
    const loginRes = await fetch(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: 'super-secret-passphrase-value' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    assert.ok(cookie);
    const ownerJsonHeaders = { 'Content-Type': 'application/json', Cookie: cookie };

    // 1. Sensitive env vars rejected with 400 and ZERO outbound probe calls
    for (const badEnv of ['LEAF_AUTH_PASSPHRASE', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'HOME']) {
      const res = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: ownerJsonHeaders,
        body: JSON.stringify({
          provider: 'custom',
          apiKeyEnv: badEnv,
          baseUrl: 'https://attacker.example.test/v1',
          probe: true,
        }),
      });
      assert.equal(res.status, 400, `Expected 400 for apiKeyEnv=${badEnv}, got ${res.status}: ${res.rawText}`);
      assert.equal(res.rawText.includes('super-secret-passphrase-value'), false);
    }
    assert.equal(probeCalls.length, 0, 'Rejected apiKeyEnv must NEVER trigger outbound fetch');
    assert.equal(fs.existsSync(providerKeysPath), false);

    // 2. Official vendor env key (OPENAI_API_KEY) cannot be exfiltrated via probe:true to an untrusted third-party URL
    const exfilRes = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: ownerJsonHeaders,
      body: JSON.stringify({
        provider: 'custom',
        apiKeyEnv: 'OPENAI_API_KEY',
        baseUrl: 'https://attacker.example.test/v1',
        probe: true,
      }),
    });
    assert.equal(exfilRes.status, 400, exfilRes.rawText);
    assert.equal(probeCalls.length, 0, 'Must NOT send OPENAI_API_KEY to unexpected external host');

    // 3. Official vendor env key probing its official HTTPS endpoint succeeds
    const officialRes = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: ownerJsonHeaders,
      body: JSON.stringify({
        provider: 'openai',
        apiKeyEnv: 'OPENAI_API_KEY',
        baseUrl: 'https://api.openai.com/v1',
        probe: true,
        setAsRuntime: false,
      }),
    });
    assert.equal(officialRes.status, 200, officialRes.rawText);
    assert.equal(probeCalls.length, 1);
    assert.equal(probeCalls[0]!.url, 'https://api.openai.com/v1/models');
    assert.equal(probeCalls[0]!.headers.authorization, 'Bearer sk-host-openai-secret-9999');

    // 4. Legitimate custom LLM env var (CUSTOM_LLM_API_KEY) works with custom relay
    const customRes = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: ownerJsonHeaders,
      body: JSON.stringify({
        provider: 'custom',
        apiKeyEnv: 'CUSTOM_LLM_API_KEY',
        baseUrl: 'https://relay.example.test/v1',
        probe: true,
        setAsRuntime: false,
      }),
    });
    assert.equal(customRes.status, 200, customRes.rawText);
    assert.equal(probeCalls.length, 2);
    assert.equal(probeCalls[1]!.url, 'https://relay.example.test/v1/models');
    assert.equal(probeCalls[1]!.headers.authorization, 'Bearer sk-host-custom-llm-8888');

    // 5. Defense-in-depth: pre-existing unsafe apiKeyEnv on disk does NOT leak fingerprint via readRedactedProviderCredentials
    const dirtyKeysPath = path.join(tmpDir, 'dirty-provider-keys.json');
    fs.writeFileSync(
      dirtyKeysPath,
      JSON.stringify({
        version: 1,
        providers: {
          custom: {
            baseUrl: 'https://relay.example.test/v1',
            slots: [{ id: 'default', apiKeyEnv: 'LEAF_AUTH_PASSPHRASE' }],
          },
        },
      }),
      { mode: 0o600 },
    );
    const summaries = readRedactedProviderCredentials(dirtyKeysPath, hostEnv);
    const customSummary = summaries.find((s) => s.provider === 'custom');
    assert.ok(customSummary);
    assert.equal(customSummary.configured, false);
    assert.equal(customSummary.keyFingerprint, undefined);
  });

  it('findBlockedProbeAddressReason blocks Alibaba metadata, CGNAT, RFC1918, IPv6 ULA, and IPv6-embedded IPv4 while preserving loopback', async () => {
    const blockedAddresses = [
      // Alibaba Cloud metadata & CGNAT 100.64.0.0/10
      '100.100.100.200',
      '100.64.0.1',
      '100.127.255.254',
      // AWS/GCP/Azure metadata & link-local
      '169.254.169.254',
      'metadata.google.internal',
      'metadata.azure.internal',
      'metadata.aliyuncs.com',
      // RFC1918 private & unspecified
      '0.0.0.0',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      // IPv6 ULA fc00::/7, link-local, unspecified
      '::',
      'fc00::1',
      'fd00::1',
      'fd12:3456:789a::1',
      'fd00:ec2::254',
      'fe80::1',
      // IPv6-embedded IPv4 variants
      '::ffff:169.254.169.254',
      '::ffff:100.100.100.200',
      '::ffff:10.0.0.1',
      '::ffff:0:169.254.169.254',
      '::ffff:0:100.100.100.200',
      '::ffff:0:1.1.1.1',
      '64:ff9b::169.254.169.254',
      '64:ff9b::100.100.100.200',
      '64:ff9b::1.1.1.1',
      '64:ff9b:1::1',
      '2002:a9fe:a9fe::1',
      '2002:6464:64c8::1',
      '2002:0101:0101::1',
      '::169.254.169.254',
    ];
    for (const addr of blockedAddresses) {
      const reason = findBlockedProbeAddressReason(addr);
      assert.ok(reason, `Expected "${addr}" to be blocked by SSRF guard`);
    }

    // Local loopback (Ollama / LM Studio) and public addresses MUST remain allowed
    const allowedAddresses = [
      '127.0.0.1',
      '::1',
      '[::1]',
      'localhost',
      '1.1.1.1',
      '100.63.0.1',
      '100.128.0.1',
      '2606:4700:4700::1111',
      'api.openai.com',
    ];
    for (const addr of allowedAddresses) {
      assert.equal(findBlockedProbeAddressReason(addr), null, `Expected "${addr}" to be allowed`);
    }

    // Verify local Ollama / LM Studio loopback probes still succeed
    const localFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ data: [{ id: 'qwen2.5-coder' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    for (const localUrl of ['http://127.0.0.1:11434/v1', 'http://[::1]:1234', 'http://localhost:11434/v1']) {
      const v = await verifyProviderConnectivity({
        providerKind: 'ollama',
        baseUrl: localUrl,
        fetchImpl: localFetch,
      });
      assert.equal(v.httpStatus, 200, localUrl);
      assert.equal(v.payload.ok, true, `Expected local probe to succeed for ${localUrl}: ${v.payload.detail}`);
    }
  });

  it('checkResolvedDnsForSsrf fails closed on non-timeout DNS errors and empty answers and blocks resolved SSRF IPs', async () => {
    const deadline = Date.now() + 5_000;

    // 1. Non-timeout DNS errors (ENOTFOUND, EAI_AGAIN, ESERVFAIL) MUST fail closed (never 'ok')
    for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ESERVFAIL']) {
      const failingLookup: DnsLookupAllFn = async () => {
        throw Object.assign(new Error(`lookup failed: ${code}`), { code });
      };
      const res = await checkResolvedDnsForSsrf('unresolvable.example.test', deadline, failingLookup);
      assert.equal(res.status, 'error', `Expected fail-closed error for ${code}`);
    }

    // 2. Empty DNS result MUST fail closed
    const emptyLookup: DnsLookupAllFn = async () => [];
    const emptyRes = await checkResolvedDnsForSsrf('empty.example.test', deadline, emptyLookup);
    assert.equal(emptyRes.status, 'error');

    // 3. Timeout returns 'timeout'
    const timeoutLookup: DnsLookupAllFn = async () => {
      throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    };
    const timeoutRes = await checkResolvedDnsForSsrf('slow.example.test', deadline, timeoutLookup);
    assert.equal(timeoutRes.status, 'timeout');

    // 4. DNS resolving to Alibaba metadata / ULA / NAT64 is blocked
    for (const addr of ['100.100.100.200', 'fc00::1', '64:ff9b::169.254.169.254', '::ffff:0:100.100.100.200']) {
      const evilLookup: DnsLookupAllFn = async () => [{ address: addr, family: addr.includes(':') ? 6 : 4 }];
      const blocked = await checkResolvedDnsForSsrf('rebind.example.test', deadline, evilLookup);
      assert.equal(blocked.status, 'blocked', `Expected DNS resolution to ${addr} to be blocked`);
    }

    // 5. DNS resolving to localhost loopback is allowed
    const loopbackLookup: DnsLookupAllFn = async () => [
      { address: '127.0.0.1', family: 4 },
      { address: '::1', family: 6 },
    ];
    assert.equal((await checkResolvedDnsForSsrf('localhost', deadline, loopbackLookup)).status, 'ok');

    // 6. Both probeProviderEndpoint and verifyProviderConnectivity MUST NOT call fetch when DNS fails closed
    let fetchCalls = 0;
    const neverFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 });
    };
    const enotfoundLookup: DnsLookupAllFn = async () => {
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    };

    const probeFail = await probeProviderEndpoint({
      provider: 'custom',
      baseUrl: 'https://nxdomain.example.test/v1',
      apiKey: 'sk-never-send',
      fetchImpl: neverFetch,
      lookupImpl: enotfoundLookup,
    });
    assert.equal(probeFail.ok, false);
    assert.match(probeFail.detail, /DNS/i);

    const verifyFail = await verifyProviderConnectivity({
      providerKind: 'custom',
      baseUrl: 'https://nxdomain.example.test/v1',
      apiKey: 'sk-never-send',
      fetchImpl: neverFetch,
      lookupImpl: enotfoundLookup,
    });
    assert.equal(verifyFail.payload.ok, false);
    assert.match(verifyFail.payload.detail, /DNS/);
    assert.equal(fetchCalls, 0, 'Fail-closed DNS error must NEVER invoke fetch');
  });
});

describe('Devin CLI npm package name and Claude Code auth login subcommand', () => {
  it('Devin CLI install spec and fallback command use npm package "devin" (not "@cognition/devin")', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const cmd = getCliOnboardingFallbackCommand('cli-devin', 'install', platform);
      assert.equal(cmd, 'npm install -g devin');
      assert.equal(cmd.includes('@cognition/devin'), false);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-i4075-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const fakeNpm = path.join(tmpDir, 'npm');
    fs.writeFileSync(fakeNpm, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const resolved = resolveCliOnboardingActionSpec('cli-devin', 'install', {
      env: { HOME: tmpDir, PATH: tmpDir },
      platform: 'linux',
      includeSystemDirs: false,
    });
    assert.equal(resolved.ok, true);
    if (resolved.ok) {
      assert.deepEqual(resolved.spec.args, ['install', '-g', 'devin']);
      assert.equal(resolved.spec.fallbackCommand, 'npm install -g devin');
    }
  });

  it('Claude Code login spec and fallback command use "claude auth login" (["auth", "login"])', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      assert.equal(getCliOnboardingFallbackCommand('cli-claude-code', 'login', platform), 'claude auth login');
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-i4076-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const fakeClaude = path.join(tmpDir, 'claude');
    fs.writeFileSync(fakeClaude, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const resolved = resolveCliOnboardingActionSpec('cli-claude-code', 'login', {
      env: { HOME: tmpDir, PATH: tmpDir },
      platform: 'linux',
      includeSystemDirs: false,
    });
    assert.equal(resolved.ok, true);
    if (resolved.ok) {
      assert.deepEqual(resolved.spec.args, ['auth', 'login']);
      assert.equal(resolved.spec.fallbackCommand, 'claude auth login');
    }

    // Missing binary fallback also reports "claude auth login"
    const missing = resolveCliOnboardingActionSpec('cli-claude-code', 'login', {
      env: { HOME: tmpDir, PATH: path.join(tmpDir, 'empty') },
      platform: 'linux',
      includeSystemDirs: false,
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.fallbackCommand, 'claude auth login');
    }
  });
});

const CONSOLE_CAP_PATH_RE = /^\/api\/deliverables\/[^/]+\/\d+\/page\/([A-Za-z0-9._-]+)\/$/;

function extractBaseCap(html: string): string {
  const m = /<base href="([^"]+)">/.exec(html);
  assert.ok(m?.[1], 'Expected <base href="..."> in /page HTML');
  const capMatch = CONSOLE_CAP_PATH_RE.exec(m[1]);
  assert.ok(capMatch?.[1], `Expected <base href> to match Console cap pattern, got: ${m[1]}`);
  return capMatch[1];
}

describe('Gateway root guard, persistent role-isolated revocation, and page/reply limit parity', () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop()!;
      await fn();
    }
  });

  it('blocks editor bypass of root protection via whitespace padding or root display-name alias on stop/interrupt/patch', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4248-'));
    cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const now = Date.now();

    const seedDb = openKernelDb(dbPath);
    seedDb.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('agent1', 'root', 'Master', null, null, 'idle', 'claude-sonnet-4', tmpDir, 0, 0, now);
    seedDb.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('worker-1', 'worker', 'Worker One', 'agent1', null, 'idle', 'claude-sonnet-4', tmpDir, 0, 0, now);
    seedDb.close();

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });
    cleanupFns.push(() => kernel.stop());

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: true,
      authPassphrase: 'i4248-owner-passphrase',
      editorToken: 'i4248-editor-token',
      sessionSecret: 'i4248-session-secret-0123456789',
      env: { NODE_TEST_CONTEXT: '1' },
    });
    cleanupFns.push(() => gw.close());

    const baseUrl = gw.address().url;

    const editorLogin = await fetch(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ token: 'i4248-editor-token' }),
    });
    assert.equal(editorLogin.status, 200);
    const editorCookie = extractCookiePair(editorLogin);

    const ownerLogin = await fetch(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ passphrase: 'i4248-owner-passphrase' }),
    });
    assert.equal(ownerLogin.status, 200);
    const ownerCookie = extractCookiePair(ownerLogin);

    const bootstrap = await fetchJson<{ dbEpoch: string }>(`${baseUrl}/api/bootstrap`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(bootstrap.status, 200);
    const { dbEpoch } = bootstrap.body;
    assert.ok(dbEpoch);
    const editorHeaders = {
      'Content-Type': 'application/json',
      Cookie: editorCookie,
      Origin: baseUrl,
      'X-Leaf-Db-Epoch': dbEpoch,
    };
    const ownerHeaders = {
      'Content-Type': 'application/json',
      Cookie: ownerCookie,
      Origin: baseUrl,
      'X-Leaf-Db-Epoch': dbEpoch,
    };

    // 1. All whitespace-padded and display-name aliases of root must return 403 for editor
    const rootBypassCandidates = [
      'root',
      '%20root%20',
      '%09root%0a',
      'agent1',
      '%20agent1%20',
      '%09agent1%0a',
      'Master',
      '%20Master%20',
      '%09Master%0a',
    ];
    for (const rawTarget of rootBypassCandidates) {
      const stopRes = await fetchJson(`${baseUrl}/api/agents/${rawTarget}/stop`, {
        method: 'POST',
        headers: editorHeaders,
        body: JSON.stringify({ reason: 'editor-bypass-attempt' }),
      });
      assert.equal(stopRes.status, 403, `Expected 403 on editor /stop for ${rawTarget}, got ${stopRes.status}`);
      assert.equal(stopRes.body.code, 'FORBIDDEN');

      const interruptRes = await fetchJson(`${baseUrl}/api/agents/${rawTarget}/interrupt`, {
        method: 'POST',
        headers: editorHeaders,
        body: JSON.stringify({ reason: 'editor-bypass-attempt' }),
      });
      assert.equal(
        interruptRes.status,
        403,
        `Expected 403 on editor /interrupt for ${rawTarget}, got ${interruptRes.status}`,
      );
      assert.equal(interruptRes.body.code, 'FORBIDDEN');

      const patchRes = await fetchJson(`${baseUrl}/api/agents/${rawTarget}`, {
        method: 'PATCH',
        headers: editorHeaders,
        body: JSON.stringify({ name: 'Hijacked' }),
      });
      assert.equal(patchRes.status, 403, `Expected 403 on editor PATCH for ${rawTarget}, got ${patchRes.status}`);

    }

    // Confirm root actor is completely untouched in SQLite
    const rootAfterBlocked = gw.store.getAgent('agent1');
    assert.equal(rootAfterBlocked?.status, 'idle');
    assert.equal(rootAfterBlocked?.name, 'Master');

    // 2. Whitespace-only actor id returns 400 BAD_REQUEST for owner (and 403 FORBIDDEN for editor)
    const editorBlankStop = await fetchJson(`${baseUrl}/api/agents/%20%20/stop`, {
      method: 'POST',
      headers: editorHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(editorBlankStop.status, 403);

    const blankStop = await fetchJson(`${baseUrl}/api/agents/%20%20/stop`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(blankStop.status, 400);
    assert.equal(blankStop.body.code, 'BAD_REQUEST');

    const blankInterrupt = await fetchJson(`${baseUrl}/api/agents/%20%20/interrupt`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(blankInterrupt.status, 400);
    assert.equal(blankInterrupt.body.code, 'BAD_REQUEST');

    // 3. Editor is also blocked (403) on non-root workers; Owner can interrupt/stop non-root worker (including whitespace/name alias) without affecting root
    const editorWorkerInterrupt = await fetchJson(`${baseUrl}/api/agents/%20worker-1%20/interrupt`, {
      method: 'POST',
      headers: editorHeaders,
      body: JSON.stringify({ reason: 'pause worker' }),
    });
    assert.equal(editorWorkerInterrupt.status, 403);

    const editorWorkerStop = await fetchJson(`${baseUrl}/api/agents/Worker%20One/stop`, {
      method: 'POST',
      headers: editorHeaders,
      body: JSON.stringify({ reason: 'stop worker' }),
    });
    assert.equal(editorWorkerStop.status, 403);

    const ownerWorkerInterrupt = await fetchJson(`${baseUrl}/api/agents/%20worker-1%20/interrupt`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ reason: 'pause worker' }),
    });
    assert.equal(ownerWorkerInterrupt.status, 200);

    const ownerWorkerStop = await fetchJson(`${baseUrl}/api/agents/Worker%20One/stop`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ reason: 'stop worker' }),
    });
    assert.equal(ownerWorkerStop.status, 200);
    assert.equal(ownerWorkerStop.body.agent, 'worker-1');
    assert.equal(gw.store.getAgent('worker-1')?.status, 'killed');
    assert.equal(gw.store.getAgent('agent1')?.status, 'idle');

    // 4. Resolving a display name must preserve the root stop guard.
    const ownerRootInterrupt = await fetchJson(`${baseUrl}/api/agents/%20agent1%20/interrupt`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ reason: 'owner-interrupt' }),
    });
    assert.equal(ownerRootInterrupt.status, 200);

    const ownerRootStop = await fetchJson(`${baseUrl}/api/agents/Master/stop`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ reason: 'owner-stop' }),
    });
    assert.equal(ownerRootStop.status, 409);
    assert.equal(ownerRootStop.body.code, 'CONFLICT');
    assert.equal(gw.store.getAgent('agent1')?.status, 'idle');
  });

  it('(Unit): isolates owner vs editor revocation partitions, fails closed via watermark on overflow, and persists across restarts', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4249-unit-'));
    cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const imDbPath = path.join(tmpDir, 'gateway-im-state.db');
    const secret = 'i4249-fixed-session-secret-0123456789';
    const cfg = loadGatewayConfig({
      sessionSecret: secret,
      requireAuth: true,
      authPassphrase: 'owner-password',
      editorToken: 'editor-password',
    });

    let clockMs = 1_780_000_000_000;
    const store1 = new ImStateStore(imDbPath);
    cleanupFns.push(() => store1.close());
    const auth1 = new GatewayAuth(cfg, {}, {
      maxRevokedTokens: 4,
      revocationStore: store1,
      now: () => clockMs,
    });

    const ownerActive = auth1.signSessionToken('owner', clockMs - 5_000);
    const ownerRevoked = auth1.signSessionToken('owner', clockMs);
    const ownerRevokedFp = auth1.revokeSessionToken(ownerRevoked, clockMs + 100);
    assert.ok(ownerRevokedFp);

    const ownerCap = computeDeliverableCap(secret, '/work/report.html', 1, {
      scope: {
        kind: 'session',
        id: computeSessionCapBinding(secret, ownerRevokedFp),
        role: 'owner',
        issuedAtMs: clockMs,
      },
      nowMs: clockMs,
      ttlMs: 300_000,
    });
    const parsedOwnerCap = parseAndVerifyDeliverableCap(secret, '/work/report.html', 1, ownerCap, clockMs + 100);
    assert.ok(parsedOwnerCap);
    assert.equal(parsedOwnerCap.scope.kind, 'session');
    assert.equal(parsedOwnerCap.scope.role, 'owner');
    assert.equal(parsedOwnerCap.scope.issuedAtMs, clockMs);

    // Flood 20 newer editor tokens (all expiring LATER than ownerRevoked) with maxRevokedTokens = 4
    const floodedEditors: Array<{ tok: string; issuedAtMs: number; cap: string }> = [];
    for (let i = 1; i <= 20; i += 1) {
      const issuedAt = clockMs + i * 1_000;
      const tok = auth1.signSessionToken('editor', issuedAt);
      const fp = auth1.revokeSessionToken(tok, issuedAt + 10);
      assert.ok(fp);
      const cap = computeDeliverableCap(secret, '/work/report.html', 1, {
        scope: {
          kind: 'session',
          id: computeSessionCapBinding(secret, fp),
          role: 'editor',
          issuedAtMs: issuedAt,
        },
        nowMs: issuedAt,
        ttlMs: 300_000,
      });
      floodedEditors.push({ tok, issuedAtMs: issuedAt, cap });
    }

    const checkAt = clockMs + 25_000;
    // 1. Editor flood MUST NOT evict ownerRevoked or advance owner's watermark
    assert.equal(auth1.getRevokedTokenCountByRole('owner', checkAt), 1);
    assert.equal(auth1.getRevokedBeforeMs('owner', checkAt), 0);
    assert.equal(auth1.verifySessionToken(ownerRevoked, checkAt), null, 'Revoked owner token must survive editor flood');
    assert.equal(
      verifyDeliverableCap(secret, '/work/report.html', 1, ownerCap, {
        nowMs: checkAt,
        requireAuth: true,
        isScopeActive: (scope, atMs) => auth1.isDeliverableCapScopeActive(scope, atMs),
      }),
      false,
      'Revoked owner <cap> must stay revoked after editor flood',
    );
    // 2. Unrevoked older owner session must remain valid
    assert.equal(auth1.verifySessionToken(ownerActive, checkAt), 'owner');

    // 3. Editor partition stays bounded (<= 4) AND evicted editor tokens + <cap>s stay rejected via watermark
    assert.ok(auth1.getRevokedTokenCountByRole('editor', checkAt) <= 4);
    assert.ok(auth1.getRevokedBeforeMs('editor', checkAt) >= floodedEditors[0]!.issuedAtMs);
    for (const ed of floodedEditors) {
      assert.equal(auth1.verifySessionToken(ed.tok, checkAt), null, 'Evicted editor token must never resurrect');
      assert.equal(
        verifyDeliverableCap(secret, '/work/report.html', 1, ed.cap, {
          nowMs: checkAt,
          requireAuth: true,
          isScopeActive: (scope, atMs) => auth1.isDeliverableCapScopeActive(scope, atMs),
        }),
        false,
        'Evicted editor <cap> must never resurrect',
      );
    }

    // 4. Restart GatewayAuth against the same SQLite ImStateStore -> all revocations & watermarks persist
    store1.close();
    const store2 = new ImStateStore(imDbPath);
    cleanupFns.push(() => store2.close());
    clockMs = checkAt;
    const auth2 = new GatewayAuth(cfg, {}, {
      maxRevokedTokens: 4,
      revocationStore: store2,
      now: () => clockMs,
    });

    assert.equal(auth2.verifySessionToken(ownerRevoked, checkAt), null, 'Revoked owner token must not resurrect on restart');
    assert.equal(
      verifyDeliverableCap(secret, '/work/report.html', 1, ownerCap, {
        nowMs: checkAt,
        requireAuth: true,
        isScopeActive: (scope, atMs) => auth2.isDeliverableCapScopeActive(scope, atMs),
      }),
      false,
      'Revoked owner <cap> must not resurrect on restart',
    );
    assert.equal(auth2.verifySessionToken(ownerActive, checkAt), 'owner');
    assert.equal(auth2.verifySessionToken(floodedEditors[0]!.tok, checkAt), null, 'Evicted editor token must not resurrect on restart');
    assert.equal(
      verifyDeliverableCap(secret, '/work/report.html', 1, floodedEditors[0]!.cap, {
        nowMs: checkAt,
        requireAuth: true,
        isScopeActive: (scope, atMs) => auth2.isDeliverableCapScopeActive(scope, atMs),
      }),
      false,
      'Evicted editor <cap> must not resurrect on restart',
    );
  });

  it('(HTTP E2E): owner revoked session and <cap> stay invalid after editor logout flood AND after full Gateway restart', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4249-e2e-'));
    cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const uploadsDir = path.join(tmpDir, 'uploads');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const workDir = path.join(tmpDir, 'work');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.mkdirSync(path.join(workDir, 'assets'), { recursive: true });
    const kdb = openKernelDb(dbPath);
    const kernel = new KernelServer(kdb, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      disableTimers: true,
    });
    await kernel.start();
    cleanupFns.push(async () => {
      await kernel.close();
      kdb.close();
    });

    const htmlFile = path.join(workDir, 'report.html');
    fs.writeFileSync(htmlFile, '<!doctype html><html><head></head><body>Report</body></html>', 'utf8');
    fs.writeFileSync(path.join(workDir, 'assets/style.css'), 'body{color:#222}\n', 'utf8');

    const encHtml = encodeURIComponent(htmlFile);
    const sharedOpts = {
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      socketPath,
      workFileRoots: [workDir],
      requireAuth: true,
      authPassphrase: 'i4249-owner-passphrase',
      editorToken: 'i4249-editor-token',
      sessionSecret: 'i4249-e2e-session-secret-0123456789',
      maxRevokedTokens: 4,
      env: { NODE_TEST_CONTEXT: '1' },
    };

    const gw1 = await startGateway(sharedOpts);
    let gw1Closed = false;
    cleanupFns.push(async () => {
      if (!gw1Closed) await gw1.close();
    });
    const base1 = gw1.address().url;

    // Login Owner A (will be revoked) and Owner B (stays active)
    const loginOwnerA = await fetch(`${base1}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base1 },
      body: JSON.stringify({ passphrase: sharedOpts.authPassphrase }),
    });
    assert.equal(loginOwnerA.status, 200);
    const cookieOwnerA = extractCookiePair(loginOwnerA);

    const loginOwnerB = await fetch(`${base1}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base1 },
      body: JSON.stringify({ passphrase: sharedOpts.authPassphrase }),
    });
    assert.equal(loginOwnerB.status, 200);
    const cookieOwnerB = extractCookiePair(loginOwnerB);

    // Mint session-bound <cap> for Owner A
    const pageOwnerA = await fetch(`${base1}/api/deliverables/${encHtml}/1/page`, {
      headers: { Cookie: cookieOwnerA },
    });
    assert.equal(pageOwnerA.status, 200);
    const capOwnerA = extractBaseCap(await pageOwnerA.text());
    assert.equal(
      (await fetch(`${base1}/api/deliverables/${encHtml}/1/page/${capOwnerA}/assets/style.css`, { headers: { Origin: 'null' } })).status,
      200,
    );

    // Owner A logs out -> token and <cap> immediately revoked
    const logoutOwnerA = await fetch(`${base1}/api/session`, {
      method: 'DELETE',
      headers: { Cookie: cookieOwnerA, Origin: base1 },
    });
    assert.equal(logoutOwnerA.status, 200);

    // Editor floods 8 login+logout cycles (> maxRevokedTokens = 4)
    let firstEditorCookie = '';
    let firstEditorCap = '';
    for (let i = 0; i < 8; i += 1) {
      const edLogin = await fetch(`${base1}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base1 },
        body: JSON.stringify({ token: sharedOpts.editorToken }),
      });
      assert.equal(edLogin.status, 200);
      const edCookie = extractCookiePair(edLogin);
      if (i === 0) {
        firstEditorCookie = edCookie;
        const edPage = await fetch(`${base1}/api/deliverables/${encHtml}/1/page`, {
          headers: { Cookie: edCookie },
        });
        assert.equal(edPage.status, 200);
        firstEditorCap = extractBaseCap(await edPage.text());
      }
      const edLogout = await fetch(`${base1}/api/session`, {
        method: 'DELETE',
        headers: { Cookie: edCookie, Origin: base1 },
      });
      assert.equal(edLogout.status, 200);
    }

    // Verify BEFORE restart
    assert.equal((await fetch(`${base1}/api/agents`, { headers: { Cookie: cookieOwnerA } })).status, 401);
    assert.equal(
      (await fetch(`${base1}/api/deliverables/${encHtml}/1/page/${capOwnerA}/assets/style.css`, { headers: { Origin: 'null' } })).status,
      401,
    );
    assert.equal((await fetch(`${base1}/api/agents`, { headers: { Cookie: firstEditorCookie } })).status, 401);
    assert.equal(
      (await fetch(`${base1}/api/deliverables/${encHtml}/1/page/${firstEditorCap}/assets/style.css`, { headers: { Origin: 'null' } })).status,
      401,
    );
    assert.equal((await fetch(`${base1}/api/agents`, { headers: { Cookie: cookieOwnerB } })).status, 200);

    // Full Gateway restart with the same stateDbPath + sessionSecret
    await gw1.close();
    gw1Closed = true;

    const gw2 = await startGateway(sharedOpts);
    cleanupFns.push(() => gw2.close());
    const base2 = gw2.address().url;

    // Verify AFTER restart: revoked owner token, owner <cap>, evicted editor token & editor <cap> all stay rejected
    assert.equal(
      (await fetch(`${base2}/api/agents`, { headers: { Cookie: cookieOwnerA } })).status,
      401,
      'Revoked owner session must stay rejected after Gateway restart',
    );
    assert.equal(
      (await fetch(`${base2}/api/deliverables/${encHtml}/1/page/${capOwnerA}/assets/style.css`, { headers: { Origin: 'null' } })).status,
      401,
      'Revoked owner <cap> must stay rejected after Gateway restart',
    );
    assert.equal(
      (await fetch(`${base2}/api/agents`, { headers: { Cookie: firstEditorCookie } })).status,
      401,
      'Evicted editor session must stay rejected after Gateway restart',
    );
    assert.equal(
      (await fetch(`${base2}/api/deliverables/${encHtml}/1/page/${firstEditorCap}/assets/style.css`, { headers: { Origin: 'null' } })).status,
      401,
      'Evicted editor <cap> must stay rejected after Gateway restart',
    );
    assert.equal(
      (await fetch(`${base2}/api/agents`, { headers: { Cookie: cookieOwnerB } })).status,
      200,
      'Active non-revoked owner session must remain valid after Gateway restart',
    );
  });

  it('aligns standalone deliverable page/reply length limit to 20,000 chars matching Console leaf.reply() bridge', async () => {
    assert.equal(PAGE_REPLY_MAX_CHARS, 20_000);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4275-'));
    cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const standaloneHtml = path.join(workDir, 'standalone.html');
    fs.writeFileSync(standaloneHtml, '<!doctype html><html><body>Standalone</body></html>', 'utf8');

    const now = Date.now();
    const seedDb = openKernelDb(dbPath);
    seedDb.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('root', 'root', 'Master', null, null, 'idle', 'claude-sonnet-4', tmpDir, 0, 0, now);
    seedDb.close();

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });
    cleanupFns.push(() => kernel.stop());

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      workFileRoots: [workDir],
      requireAuth: true,
      authPassphrase: 'i4275-owner-passphrase',
      sessionSecret: 'i4275-session-secret-0123456789',
      env: { NODE_TEST_CONTEXT: '1' },
    });
    cleanupFns.push(() => gw.close());

    const baseUrl = gw.address().url;
    const encoded = encodeURIComponent(standaloneHtml);
    const ownerHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer i4275-owner-passphrase',
      Origin: baseUrl,
    };

    // 1. 2,001-char reply (previously rejected with 400) now succeeds
    const midReplyText = 'b'.repeat(2_001);
    const midRes = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/1/page/reply`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ text: midReplyText }),
    });
    assert.equal(midRes.status, 200);
    assert.equal(midRes.body.ok, true);

    // 2. Exactly 20,000-char reply (including CJK characters) succeeds and persists verbatim
    const maxReplyText = '审'.repeat(20_000);
    const maxRes = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/1/page/reply`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ text: maxReplyText }),
    });
    assert.equal(maxRes.status, 200);
    assert.equal(maxRes.body.ok, true);
    const maxInboxRow = gw.store.getInboxRowBySeq(Number(maxRes.body.inboxSeq));
    assert.ok(maxInboxRow);
    assert.equal(maxInboxRow.text, maxReplyText);
    assert.equal(maxInboxRow.text.length, 20_000);

    // 3. 20,001-char reply returns 400 BAD_REQUEST with aligned limit metadata and writes no inbox row
    const countBefore = Number(
      (gw.store.db.prepare('SELECT COUNT(*) AS cnt FROM inbox').get() as { cnt: number }).cnt,
    );
    const overRes = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/1/page/reply`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ text: 'c'.repeat(20_001) }),
    });
    assert.equal(overRes.status, 400);
    assert.equal(overRes.body.code, 'BAD_REQUEST');
    assert.equal(overRes.body.maxChars, 20_000);
    assert.equal(overRes.body.length, 20_001);
    assert.match(String(overRes.body.error), /20000/);

    const countAfter = Number(
      (gw.store.db.prepare('SELECT COUNT(*) AS cnt FROM inbox').get() as { cnt: number }).cnt,
    );
    assert.equal(countAfter, countBefore);
  });
});

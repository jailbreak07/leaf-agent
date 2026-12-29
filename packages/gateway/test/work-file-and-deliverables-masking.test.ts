import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { KernelServer, openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { buildOfflineDeliverableHtml } from '../src/deliverables/readers.ts';
import { inspectDeliverableMeta } from '../src/deliverables.ts';
import { GatewayServer } from '../src/server.ts';
import { fetchJson, rawRequest } from './helpers/http.ts';

const credentialLines = [
  '报告', '-----BEGIN ' + 'PRIVATE KEY-----\nZmFrZQ==\n-----END PRIVATE KEY-----',
  'eyJ' + 'abcde.abcdefgh.abcdefgh', 'Bearer abcdefghijklmnop', 'AI' + 'zaabcdefghijkl',
  'lp_abcdefghijklmnopqrst', 'OPENAI_API_KEY=opaque-value', 'ya29.abcdefgh',
  'LTAIabcdefghijkl', 'ASIA' + '1234567890123456', 'https://user:pass@example.org',
  'tvly-' + 'abcdefghijklmnop', 'glpat_' + 'abcdefghijklmnop',
];
const credentials = credentialLines.join('\n');
const maskedLines = [
  '报告', '[REDACTED_PRIVATE_KEY]', '[REDACTED]', 'Bearer [REDACTED]', '[REDACTED]',
  '[REDACTED]', 'OPENAI_API_KEY=[REDACTED]', '[REDACTED]', '[REDACTED]', '[REDACTED]',
  'https://[REDACTED]@example.org', '[redacted tvly-key]', '[redacted github-token]',
];
const masked = maskedLines.join('\n');

describe('Work-file and deliverables credential masking & charset decoding', () => {
  let tmpDir: string;
  let sampleMdPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gw: GatewayServer;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-work-file-masking-'));
    sampleMdPath = path.join(tmpDir, 'notes.md');
    fs.writeFileSync(
      sampleMdPath,
      [
        '# Notes',
        '',
        credentials,
        'Fake key sk-' + 'abcdefghijklmnopqrstuvwxyz123456 should be masked.',
        '',
      ].join('\n'),
    );

    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    kernelDb = openKernelDb(dbPath);
    kernelServer = new KernelServer(kernelDb, { socketPath });
    await kernelServer.start();

    gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      workFileRoots: [tmpDir],
    });
    await gw.start();
    baseUrl = gw.address().url;
  });

  after(async () => {
    await gw?.close();
    await kernelServer?.close();
    kernelDb?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('masks credentials consistently in work files and deliverables', async () => {
    const file = encodeURIComponent(sampleMdPath);
    for (const url of [`/api/work-file?path=${file}`, `/api/deliverables/${file}/1`]) {
      const res = await fetchJson(`${baseUrl}${url}`);
      assert.equal(res.status, 200);
      assert.ok(String(res.body.text).includes(masked), url);
    }
  });

  it('decodes CSV previews while keeping raw bytes and their charset together', async () => {
    const csv = 'ID,Amount,Decision\nA,12000,不准付款\nB,12000,批准付款\n';
    const gbk = Buffer.concat([
      Buffer.from('ID,Amount,Decision\nA,12000,'), Buffer.from('b2bbd7bcb8b6bfee', 'hex'),
      Buffer.from('\nB,12000,'), Buffer.from('c5fad7bcb8b6bfee0a', 'hex'),
    ]);
    const le = Buffer.from('\ufeff' + csv, 'utf16le');
    const cases = [
      [Buffer.from(csv), 'utf-8', csv],
      [Buffer.from('\ufeff' + csv), 'utf-8', csv],
      [gbk, 'gb18030', csv],
      [Buffer.concat([gbk, Buffer.from('9439fc36', 'hex')]), 'gb18030', csv + '😀'],
      [le, 'utf-16le', csv],
      [Buffer.from(le).swap16(), 'utf-16be', csv],
    ] as const;
    for (const [bytes, charset, expected] of cases) {
      const file = path.join(tmpDir, 'payments.csv');
      fs.writeFileSync(file, bytes);
      const encoded = encodeURIComponent(file);
      for (const url of [`/api/work-file?path=${encoded}`, `/api/deliverables/${encoded}/1`]) {
        const res = await fetchJson(baseUrl + url);
        assert.equal(res.status, 200);
        assert.equal(res.body.text, expected, charset);
      }
      const raw = await rawRequest(`${baseUrl}/api/deliverables/${encoded}/1/raw?download=1`);
      assert.equal(raw.headers['content-type'], `text/csv; charset=${charset}`);
      assert.deepEqual(raw.body, bytes);
    }
  });

  it('keeps UTF-8 titles when the sample ends inside a character and rejects aligned NULs', async () => {
    const file = path.join(tmpDir, 'sample.md');
    const title = '# 付款记录\n';
    fs.writeFileSync(file, title + 'x'.repeat(8190 - Buffer.byteLength(title)) + '文');
    assert.equal(inspectDeliverableMeta(file, 'md', { roots: [tmpDir] })?.title, '付款记录');
    for (const bytes of [Buffer.from('a\0b'), Buffer.from('\ufeffa\0b', 'utf16le')]) {
      fs.writeFileSync(file, bytes);
      assert.equal((await fetchJson(`${baseUrl}/api/work-file?path=${encodeURIComponent(file)}`)).status, 400);
    }
  });

  it('masks UTF-16 credentials before returning the redacted UTF-8 download', async () => {
    for (const ext of ['txt', 'unknown']) {
      const file = path.join(tmpDir, `report-utf16.${ext}`);
      fs.writeFileSync(file, '\ufeff' + credentials, 'utf16le');
      const raw = await rawRequest(`${baseUrl}/api/deliverables/${encodeURIComponent(file)}/1/raw`);
      if (ext === 'txt') assert.equal(raw.headers['content-type'], 'text/plain; charset=utf-8');
      assert.equal(raw.body.toString(), masked);
    }
  });

  it('serves masked raw UTF-8 bytes with matching GET and HEAD lengths', async () => {
    for (const ext of ['txt', 'md', 'json', 'html', 'xml', 'svg', 'yaml', 'log', 'ts', 'js', 'csv', 'unknown']) {
      const file = path.join(tmpDir, `report.${ext}`);
      const wrap = (lines: string[]) => {
        if (ext === 'json') return JSON.stringify({ report: lines });
        const value = lines.join('\n');
        return ext === 'html' ? `<pre>${value}</pre>` : value;
      };
      fs.writeFileSync(file, wrap(credentialLines));
      const url = `${baseUrl}/api/deliverables/${encodeURIComponent(file)}/1/raw?download=1`;
      const maskedText = wrap(maskedLines);
      const expected = Buffer.from(ext === 'html' ? buildOfflineDeliverableHtml(maskedText) : maskedText);
      const res = await rawRequest(url);
      assert.equal(res.status, 200, ext);
      assert.equal(res.body.toString(), expected.toString(), ext);
      assert.equal(Number(res.headers['content-length']), expected.length);
      const head = await rawRequest(url, { method: 'HEAD' });
      assert.equal(Number(head.headers['content-length']), expected.length);
      assert.equal(head.headers.etag, res.headers.etag);
      assert.equal((await rawRequest(url, { headers: { 'If-None-Match': res.headers.etag! } })).status, 304);
      if (ext === 'html') {
        const bareUrl = `${baseUrl}/api/deliverables/${encodeURIComponent(file)}/1/raw`;
        const bareExpected = Buffer.from(maskedText);
        const bareRes = await rawRequest(bareUrl);
        assert.equal(bareRes.status, 200, 'bare html');
        assert.equal(bareRes.body.toString(), bareExpected.toString(), 'bare html');
        assert.equal(Number(bareRes.headers['content-length']), bareExpected.length);
        const bareHead = await rawRequest(bareUrl, { method: 'HEAD' });
        assert.equal(Number(bareHead.headers['content-length']), bareExpected.length);
      }
    }
  });

  it('preserves binary bytes and refuses oversized text streaming', async () => {
    for (const ext of ['png', 'bin', 'zip']) {
      const file = path.join(tmpDir, `asset.${ext}`);
      const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a00', 'hex'), Buffer.from(credentials)]);
      fs.writeFileSync(file, bytes);
      const res = await rawRequest(`${baseUrl}/api/deliverables/${encodeURIComponent(file)}/1/raw`);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, bytes);
    }
    const file = path.join(tmpDir, 'oversized.log');
    fs.writeFileSync(file, credentials);
    fs.truncateSync(file, 17 * 1024 * 1024);
    const res = await rawRequest(`${baseUrl}/api/deliverables/${encodeURIComponent(file)}/1/raw`);
    assert.equal(res.status, 413);
  });

  it('serves.ts/.patch/.csv/.md inline on /raw with readable text/plain and real filename while keeping ?download=1 and binary/active attachments', async () => {
    const inlineCases = [
      { name: 'demo.ts', content: 'export const answer: number = 42;\n', downloadMime: 'text/plain; charset=utf-8' },
      { name: 'fix.patch', content: '--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+new\n', downloadMime: 'text/plain; charset=utf-8' },
      { name: 'changes.diff', content: 'diff --git a/a b/a\n-1\n+2\n', downloadMime: 'text/plain; charset=utf-8' },
      { name: 'report.csv', content: 'id,amount\n1,100\n', downloadMime: 'text/csv; charset=utf-8' },
      { name: 'table.tsv', content: 'id\tamount\n1\t100\n', downloadMime: 'text/tab-separated-values; charset=utf-8' },
      { name: 'notes-inline.md', content: '# Notes\n\nhello\n', downloadMime: 'text/markdown; charset=utf-8' },
    ] as const;

    for (const tc of inlineCases) {
      const file = path.join(tmpDir, tc.name);
      fs.writeFileSync(file, tc.content, 'utf8');
      const encoded = encodeURIComponent(file);

      const inlineRes = await rawRequest(`${baseUrl}/api/deliverables/${encoded}/1/raw`);
      assert.equal(inlineRes.status, 200, tc.name);
      assert.equal(inlineRes.headers['content-type'], 'text/plain; charset=utf-8', `${tc.name} inline Content-Type`);
      assert.equal(inlineRes.headers['content-disposition'], `inline; filename="${tc.name}"`, `${tc.name} inline Content-Disposition`);
      assert.equal(inlineRes.headers['x-content-type-options'], 'nosniff', tc.name);
      assert.equal(inlineRes.headers['content-security-policy'], 'sandbox', tc.name);
      assert.equal(inlineRes.body.toString('utf8'), tc.content, tc.name);

      const headRes = await rawRequest(`${baseUrl}/api/deliverables/${encoded}/1/raw`, { method: 'HEAD' });
      assert.equal(headRes.status, 200, `${tc.name} HEAD`);
      assert.equal(headRes.headers['content-type'], 'text/plain; charset=utf-8', `${tc.name} HEAD Content-Type`);
      assert.equal(headRes.headers['content-disposition'], `inline; filename="${tc.name}"`, `${tc.name} HEAD Content-Disposition`);

      const dlRes = await rawRequest(`${baseUrl}/api/deliverables/${encoded}/1/raw?download=1`);
      assert.equal(dlRes.status, 200, `${tc.name} ?download=1`);
      assert.equal(dlRes.headers['content-type'], tc.downloadMime, `${tc.name} ?download=1 Content-Type`);
      assert.equal(dlRes.headers['content-disposition'], `attachment; filename="${tc.name}"`, `${tc.name} ?download=1 Content-Disposition`);
    }

    // Chinese filenames emit RFC 6266 inline headers without ERR_INVALID_CHAR
    const zhCsv = path.join(tmpDir, '销售报表.csv');
    fs.writeFileSync(zhCsv, '门店,金额\n甲,100\n', 'utf8');
    const zhRes = await rawRequest(`${baseUrl}/api/deliverables/${encodeURIComponent(zhCsv)}/1/raw`);
    assert.equal(zhRes.status, 200);
    assert.equal(zhRes.headers['content-type'], 'text/plain; charset=utf-8');
    assert.match(String(zhRes.headers['content-disposition'] ?? ''), /^inline;\s*filename="[\x20-\x7e]+"/);
    assert.ok(String(zhRes.headers['content-disposition'] ?? '').includes(`filename*=UTF-8''${encodeURIComponent('销售报表.csv')}`));

    // GB18030 CSV keeps its charset on inline preview while rewriting media type to text/plain
    const gbkCsv = path.join(tmpDir, 'gbk-preview.csv');
    const gbkBytes = Buffer.concat([Buffer.from('ID,Decision\nA,'), Buffer.from('b2bbd7bcb8b6bfee0a', 'hex')]);
    fs.writeFileSync(gbkCsv, gbkBytes);
    const gbkInline = await rawRequest(`${baseUrl}/api/deliverables/${encodeURIComponent(gbkCsv)}/1/raw`);
    assert.equal(gbkInline.status, 200);
    assert.equal(gbkInline.headers['content-type'], 'text/plain; charset=gb18030');
    assert.equal(gbkInline.headers['content-disposition'], 'inline; filename="gbk-preview.csv"');
    assert.deepEqual(gbkInline.body, gbkBytes);

    // Genuine binary files never fall back to an unnamed "raw" download
    const binXlsx = path.join(tmpDir, 'budget.xlsx');
    const xlsxBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02, 0x03]);
    fs.writeFileSync(binXlsx, xlsxBytes);
    const xlsxRes = await rawRequest(`${baseUrl}/api/deliverables/${encodeURIComponent(binXlsx)}/1/raw`);
    assert.equal(xlsxRes.status, 200);
    assert.equal(xlsxRes.headers['content-type'], 'application/octet-stream');
    assert.equal(xlsxRes.headers['content-disposition'], 'attachment; filename="budget.xlsx"');

    // Active MIME files stay forced attachment on /raw
    const activeJs = path.join(tmpDir, 'script.js');
    fs.writeFileSync(activeJs, 'console.log(1);\n', 'utf8');
    const jsRes = await rawRequest(`${baseUrl}/api/deliverables/${encodeURIComponent(activeJs)}/1/raw`);
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.headers['content-disposition'], 'attachment; filename="script.js"');
  });
});

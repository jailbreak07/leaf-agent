import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resolveFeishuConfig } from '../src/config.ts';
import { FeishuApiClient, resolveDefaultAttachmentsDir } from '../src/index.ts';

const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('Feishu default attachment directory resolution', () => {
  it('resolves LEAF_ATTACHMENTS_DIR -> <LEAF_DATA_DIR>/attachments -> ~/.leaf/attachments -> <tmpdir>/leaf-attachments', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-feishu-att-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const explicitAtt = path.join(root, 'custom-attachments');
    const explicitData = path.join(root, 'custom-data');
    const writableHome = path.join(root, 'user-home');
    const customTmp = path.join(root, 'custom-tmp');
    fs.mkdirSync(writableHome, { recursive: true });
    fs.mkdirSync(customTmp, { recursive: true });

    // 1. LEAF_ATTACHMENTS_DIR wins over LEAF_DATA_DIR and HOME
    assert.equal(
      resolveDefaultAttachmentsDir({
        env: {
          LEAF_ATTACHMENTS_DIR: explicitAtt,
          LEAF_DATA_DIR: explicitData,
          HOME: writableHome,
          TMPDIR: customTmp,
        },
      }),
      explicitAtt,
    );

    // 2. LEAF_DATA_DIR (or config dataDir) wins over HOME
    assert.equal(
      resolveDefaultAttachmentsDir({
        env: {
          LEAF_DATA_DIR: explicitData,
          HOME: writableHome,
          TMPDIR: customTmp,
        },
      }),
      path.join(explicitData, 'attachments'),
    );
    assert.equal(
      resolveDefaultAttachmentsDir({
        dataDir: path.join(root, 'cfg-data'),
        env: { HOME: writableHome, TMPDIR: customTmp },
      }),
      path.join(root, 'cfg-data', 'attachments'),
    );

    // 3. Writable HOME resolves to ~/.leaf/attachments even before ~/.leaf exists
    assert.equal(
      resolveDefaultAttachmentsDir({
        env: { HOME: writableHome, TMPDIR: customTmp },
      }),
      path.join(writableHome, '.leaf', 'attachments'),
    );

    // 4. Unwritable or non-creatable HOME (e.g. file blocking parent path) falls back to <tmpdir>/leaf-attachments
    const blockingFile = path.join(root, 'not-a-directory');
    fs.writeFileSync(blockingFile, 'file');
    assert.equal(
      resolveDefaultAttachmentsDir({
        env: { HOME: path.join(blockingFile, 'nested-home'), TMPDIR: customTmp },
      }),
      path.join(customTmp, 'leaf-attachments'),
    );
  });

  it('persists downloaded Feishu image resources under configured dataDir/attachments when LEAF_ATTACHMENTS_DIR is unset', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-feishu-dl-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dataDir = path.join(root, 'instance-data');

    const prevAtt = process.env.LEAF_ATTACHMENTS_DIR;
    const prevData = process.env.LEAF_DATA_DIR;
    delete process.env.LEAF_ATTACHMENTS_DIR;
    delete process.env.LEAF_DATA_DIR;
    t.after(() => {
      if (prevAtt === undefined) delete process.env.LEAF_ATTACHMENTS_DIR;
      else process.env.LEAF_ATTACHMENTS_DIR = prevAtt;
      if (prevData === undefined) delete process.env.LEAF_DATA_DIR;
      else process.env.LEAF_DATA_DIR = prevData;
    });

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-tok', expire: 7200 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(SAMPLE_PNG, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': String(SAMPLE_PNG.length) },
      });
    };

    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_test',
        appSecret: 'sec_test',
        dataDir,
        fetchImpl,
      }),
    );

    const saved = await client.downloadMessageResource('om_msg_01', 'img_key_01', 'image');
    assert.ok(saved?.localPath);
    assert.equal(path.dirname(saved.localPath), path.join(fs.realpathSync(dataDir), 'attachments'));
    assert.deepEqual(fs.readFileSync(saved.localPath), SAMPLE_PNG);
  });
});

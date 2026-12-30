import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { inboxImageUrls, resolveInboxAttachments } from '../src/inbox-attachments.ts';
import { oarUploadImages } from '../../harness/src/index.ts';
import { renderScreenImage, SCREEN_IMAGE_SUFFIX } from '../../platform/src/index.ts';
import { assembleCompactHandoff } from '../src/compact-handoff.ts';
import { buildAgyContinuityHistory } from '../src/harness-session-continuity.ts';
import { formatAgyInboxPromptItem, resolveUploadDir } from '../src/harness-turn-helpers.ts';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

describe('runner/harness-turn-helpers: inbound image attachment local path formatting', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-att-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('appends readable localPath with real extension for Feishu post attachments without duplicating existing paths', () => {
    const imgPath = path.join(tmpDir, 'om_post_1_img_v3_shot.png');
    fs.writeFileSync(imgPath, PNG_BYTES);

    // 1. Post with text + image attachment not yet in text
    const postPrompt = formatAgyInboxPromptItem(
      {
        seq: 12,
        targetActorId: 'root',
        senderId: 'im:feishu:ou_1',
        kind: 'user_message',
        refId: null,
        payload: {
          text: '请看报错截图',
          attachments: [
            { kind: 'image', type: 'image', name: 'img_v3_shot.png', mimeType: 'image/png', localPath: imgPath },
          ],
        },
      },
      '请看报错截图',
      { attachmentsDir: tmpDir },
    );
    assert.ok(postPrompt.includes('请看报错截图'));
    assert.ok(postPrompt.includes(`[image: img_v3_shot.png] (${fs.realpathSync(imgPath)})`), `expected localPath in prompt: ${postPrompt}`);

    // 2. Bare image message whose expandedText already includes localPath -> must not duplicate
    const bareText = `[image: img_v3_shot.png] (${imgPath})`;
    const barePrompt = formatAgyInboxPromptItem(
      {
        seq: 13,
        targetActorId: 'root',
        senderId: 'im:feishu:ou_1',
        kind: 'user_message',
        refId: null,
        payload: {
          text: bareText,
          attachments: [
            { kind: 'image', type: 'image', name: 'img_v3_shot.png', mimeType: 'image/png', localPath: imgPath },
          ],
        },
      },
      bareText,
      { attachmentsDir: tmpDir },
    );
    assert.equal(barePrompt.split(imgPath).length - 1, 1, 'must not duplicate already-present localPath');
  });

  it('resolves Console /api/images/<blob> references to real-extension local paths under uploadsDir', () => {
    const imagesDir = path.join(tmpDir, 'images');
    fs.mkdirSync(imagesDir, { recursive: true });
    const blob = crypto.createHash('sha256').update(PNG_BYTES).digest('hex');
    const diskPath = path.join(imagesDir, `${blob}.png`);
    fs.writeFileSync(diskPath, PNG_BYTES);
    fs.writeFileSync(
      path.join(imagesDir, `${blob}.meta.json`),
      JSON.stringify({ id: blob, name: `${blob}.png`, mime: 'image/png', ext: '.png', size: PNG_BYTES.byteLength }),
    );

    const prompt = formatAgyInboxPromptItem(
      {
        seq: 21,
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        refId: null,
        payload: {
          text: `Look at ![shot.png](/api/images/${blob})`,
          images: [{ url: `/api/images/${blob}`, name: 'shot.png' }],
        },
      },
      `Look at ![shot.png](/api/images/${blob})`,
      { uploadsDir: tmpDir },
    );
    assert.ok(prompt.includes(`[image: shot.png] (${fs.realpathSync(diskPath)})`), `expected resolved .png local path in prompt: ${prompt}`);
  });

  it('promotes only explicit owner image uploads and never forwards client-provided paths or image data', () => {
    const imagesDir = path.join(tmpDir, 'images');
    fs.mkdirSync(imagesDir);
    const blob = crypto.createHash('sha256').update(PNG_BYTES).digest('hex');
    const file = path.join(imagesDir, `${blob}.png`);
    fs.writeFileSync(file, PNG_BYTES);
    const url = `/api/images/${blob}`;
    const opts = { env: { LEAF_UPLOADS_DIR: tmpDir } };
    const owner = { senderId: 'user', kind: 'issue_say' };
    const text = `> ![quoted](${url})`;
    const spoofed = { localPath: file, base64: 'ignored', dataUrl: 'data:image/png;base64,ignored' };
    const payload = { text, images: [
      spoofed, `https://example.org${url}`, '/api/images/../file', '/api/files/notes',
      { url, ...spoofed }, url,
    ], attachments: [{ type: 'file', name: 'notes.txt' }] };
    assert.deepEqual(inboxImageUrls([{ ...owner, payload }, { ...owner, payload }]), [url]);
    assert.deepEqual(inboxImageUrls([{ ...owner, payload: { text } }, { ...owner, senderId: 'worker', payload }]), []);
    assert.deepEqual(resolveInboxAttachments({ ...owner, payload }, opts), [
      ...payload.attachments, { type: 'image', localPath: fs.realpathSync(file) },
    ]);
    assert.deepEqual(resolveInboxAttachments({ ...owner, senderId: 'worker', payload }, opts), payload.attachments);
    assert.equal(resolveInboxAttachments({ ...owner, payload: { text, files: [url] } }, opts), undefined);
    fs.unlinkSync(file);
    assert.deepEqual(resolveInboxAttachments({ ...owner, payload }, opts), payload.attachments);
  });

  it('maps verified, local Feishu paths to a turn-scoped WebP while preserving the original', async () => {
    const root = fs.realpathSync(tmpDir);
    const file = path.join(root, 'om_图.png');
    const png = fs.readFileSync(new URL('../../../apps/console/e2e/golden/01-overview-3pane.png', import.meta.url));
    fs.writeFileSync(file, png);
    const item = {
      senderId: 'im:feishu:ou_1', kind: 'user_message',
      payload: { attachments: [{ kind: 'image', localPath: file }] },
    };
    const urls = inboxImageUrls([item], undefined, undefined, root);
    assert.deepEqual(urls, ['/api/attachments/' + encodeURIComponent(path.basename(file))]);
    assert.deepEqual(inboxImageUrls([{ ...item, senderId: 'worker' }], undefined, undefined, root), []);
    const text = `[image: shot.png] (${file})`;
    for (const driver of ['agy-stream-json', 'oar-agy', 'oar-claude', 'oar-codex']) {
      const env = { LEAF_ATTACHMENTS_DIR: root };
      const native = driver !== 'agy-stream-json';
      using denied = await oarUploadImages(driver, urls, env, root, { roBinds: [root], denyRead: [file] });
      assert.deepEqual(denied.prompt(text), {
        text: native
          ? `${text}\n<image-unavailable url="${urls[0]}" code="ACCESS_DENIED">图片不在本轮允许读取的范围内，未附图。请在回复中说明缺图原因。</image-unavailable>`
          : text,
      });
      using uploads = await oarUploadImages(driver, urls, env, root, { roBinds: [root] });
      const [screen] = uploads.temporaryFiles;
      assert.equal(path.extname(screen!), '.webp');
      assert.deepEqual(
        uploads.prompt(text),
        native
          ? {
              text: `[image: shot.png] (${screen})`,
              artifacts: [{ kind: 'image', id: path.basename(file), path: screen!, mimeType: 'image/webp' }],
            }
          : { text: `[image: shot.png] (${screen})` },
      );
      assert.ok(fs.statSync(screen!).size < png.length);
    }
    assert.deepEqual(fs.readdirSync(root), [path.basename(file)]);
    assert.deepEqual(fs.readFileSync(file), png);
  });

  it('reuses a verified Gateway copy through parent forwarding and falls back if it is replaced', async () => {
    const root = fs.realpathSync(tmpDir);
    const images = path.join(root, 'images');
    fs.mkdirSync(images);
    const png = fs.readFileSync(new URL('../../../apps/console/e2e/golden/01-overview-3pane.png', import.meta.url));
    const id = crypto.createHash('sha256').update(png).digest('hex');
    const file = path.join(images, id + '.png');
    const screen = path.join(images, id + SCREEN_IMAGE_SUFFIX);
    fs.writeFileSync(file, png);
    const rendered = await renderScreenImage(png, 'image/png');
    fs.writeFileSync(screen, rendered!.data, 'base64');
    const actor = { id: 'w1', kind: 'worker' as const, parentId: 'agent1', projectId: null };
    const item = { senderId: 'agent1', targetActorId: actor.id, kind: 'delegate', payload: { goal: `看 (${screen})` } };
    const urls = inboxImageUrls([item], actor, root);
    assert.deepEqual(urls, ['/api/images/' + id]);
    const env = { LEAF_UPLOADS_DIR: root };
    assert.deepEqual(resolveInboxAttachments(item, { env, actor }), [{ type: 'image', localPath: file }]);
    const owner = {
      seq: 21, senderId: 'user', targetActorId: 'root', kind: 'user_message', refId: null,
      payload: { images: [{ url: urls[0], name: 'shot' }] },
    };
    const prompt = formatAgyInboxPromptItem(owner, 'look', { uploadsDir: root });
    assert.ok(prompt.includes(`[image: shot] (${file})`));
    using denied = await oarUploadImages('agy-stream-json', urls, env, root, { roBinds: [images], denyRead: [file] });
    assert.equal(denied.prompt(prompt).text, prompt);
    using agy = await oarUploadImages('agy-stream-json', urls, env, root, { roBinds: [images] });
    assert.ok(agy.prompt(prompt).text.includes(`[image: shot] (${screen})`));
    using uploads = await oarUploadImages('oar-codex', urls, env, root, { roBinds: [images] });
    assert.equal(uploads.artifacts[0]?.path, screen);
    assert.deepEqual(uploads.temporaryFiles, []);
    fs.truncateSync(screen, 16);
    using replaced = await oarUploadImages('oar-claude', urls, env, root, { roBinds: [images] });
    assert.notEqual(replaced.artifacts[0]?.path, screen);
    assert.equal(fs.readFileSync(replaced.artifacts[0]!.path!, 'base64'), rendered!.data);
    assert.equal(replaced.prompt(item.payload.goal).text, `看 (${replaced.artifacts[0]!.path})`);
    fs.unlinkSync(file);
    assert.deepEqual(inboxImageUrls([item], actor, root), []);
    using deleted = await oarUploadImages('oar-claude', urls, env, root, { roBinds: [images] });
    assert.equal(deleted.artifacts.length, 0);
  });

  it('forwards only direct parent upload references to the intended worker', () => {
    const actor = { id: 'w1', kind: 'worker' as const, parentId: 'agent1', projectId: null };
    const opts = { actor, env: { LEAF_UPLOADS_DIR: tmpDir } };
    const id = 'a'.repeat(64);
    const url = '/api/images/' + id;
    const file = path.join(tmpDir, 'images', id + '.png');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, PNG_BYTES);
    const parent = { senderId: 'agent1', targetActorId: actor.id, kind: 'delegate' };
    const images = [{ url, localPath: '/ignored', dataUrl: 'ignored' }, url];
    for (const item of [
      { ...parent, payload: { images } },
      { ...parent, payload: { goal: '看 [image: shot] (' + fs.realpathSync(file) + ')' } },
      { ...parent, payload: { goal: '看 ![图](' + url + ')' } },
      { ...parent, kind: 'message', payload: { body: '看 ' + url } },
      { ...parent, kind: 'issue_say', payload: { text: url } },
    ]) {
      assert.deepEqual(inboxImageUrls([item, item], actor, tmpDir), [url]);
      assert.deepEqual(resolveInboxAttachments(item, opts), [{ type: 'image', localPath: fs.realpathSync(file) }]);
    }
    const direct = { ...parent, payload: { goal: url, images } };
    for (const item of [
      { ...direct, senderId: 'sibling' }, { ...direct, targetActorId: 'w2' },
      { ...direct, kind: 'wait.satisfied' }, { ...direct, kind: 'external' },
      { ...direct, payload: { images, cc: true } }, { ...direct, payload: { images, external: true } },
      { ...parent, payload: { goal: `https://host${url} ${url}/extra ${url}?q=1 /other${file} ${file}.txt\n> ![quoted](${url})` } },
    ]) {
      assert.deepEqual(inboxImageUrls([item], actor, tmpDir), []);
      assert.equal(resolveInboxAttachments(item, opts), undefined);
    }
    assert.deepEqual(inboxImageUrls([direct]), []);
    assert.deepEqual(inboxImageUrls([direct], { ...actor, kind: 'project' }), []);
  });

  it('forwards verified /api/attachments/ URLs and local attachment paths from parent to worker and recognizes .heic/.heif', () => {
    const attDir = fs.realpathSync(fs.mkdtempSync(path.join(tmpDir, 'att-')));
    const shotPath = path.join(attDir, 'om_feishu_1_img.png');
    const heicPath = path.join(attDir, 'om_feishu_2_photo.heic');
    const notePath = path.join(attDir, 'om_feishu_3_notes.txt');
    const outsidePath = path.join(tmpDir, 'escape.png');
    fs.writeFileSync(shotPath, PNG_BYTES);
    fs.writeFileSync(heicPath, Buffer.from('000000186674797068656963', 'hex'));
    fs.writeFileSync(notePath, 'plain text');
    fs.writeFileSync(outsidePath, PNG_BYTES);
    fs.symlinkSync(outsidePath, path.join(attDir, 'sym_escape.png'));

    const actor = { id: 'w1', kind: 'worker' as const, parentId: 'agent1', projectId: null };
    const parent = { senderId: 'agent1', targetActorId: actor.id, kind: 'delegate' };
    const opts = { actor, env: { LEAF_ATTACHMENTS_DIR: attDir } };

    // 1. /api/attachments/<name> URL and canonical local path are both forwarded and resolved
    const byUrl = { ...parent, payload: { goal: '请看飞书截图 /api/attachments/om_feishu_1_img.png 排查' } };
    const byPath = { ...parent, payload: { goal: `请看 [image: shot] (${shotPath})` } };
    const byHeic = { ...parent, payload: { goal: '手机原图 /api/attachments/om_feishu_2_photo.heic' } };
    assert.deepEqual(inboxImageUrls([byUrl], actor, undefined, attDir), ['/api/attachments/om_feishu_1_img.png']);
    assert.deepEqual(inboxImageUrls([byPath], actor, undefined, attDir), ['/api/attachments/om_feishu_1_img.png']);
    assert.deepEqual(inboxImageUrls([byHeic], actor, undefined, attDir), ['/api/attachments/om_feishu_2_photo.heic']);
    assert.deepEqual(resolveInboxAttachments(byUrl, opts), [{ type: 'image', localPath: shotPath }]);
    assert.deepEqual(resolveInboxAttachments(byPath, opts), [{ type: 'image', localPath: shotPath }]);

    // 2. Non-images, symlinks, traversal, query strings, external URLs, quoted lines, and non-parents are rejected
    for (const bad of [
      { ...parent, payload: { goal: '/api/attachments/om_feishu_3_notes.txt' } },
      { ...parent, payload: { goal: '/api/attachments/sym_escape.png' } },
      { ...parent, payload: { goal: '/api/attachments/..%2Fescape.png' } },
      { ...parent, payload: { goal: 'https://evil.test/api/attachments/om_feishu_1_img.png' } },
      { ...parent, payload: { goal: '/api/attachments/om_feishu_1_img.png?q=1' } },
      { ...parent, payload: { goal: `> /api/attachments/om_feishu_1_img.png` } },
      { ...parent, senderId: 'sibling', payload: { goal: '/api/attachments/om_feishu_1_img.png' } },
    ]) {
      assert.deepEqual(inboxImageUrls([bad], actor, undefined, attDir), []);
      assert.equal(resolveInboxAttachments(bad, opts), undefined);
    }

    // 3. platform formatInboxAttachmentLines classifies .heic/.heif under /api/attachments/ as [image: ...]
    const promptHeic = formatAgyInboxPromptItem(
      {
        seq: 99,
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        refId: null,
        payload: { text: '看图 /api/attachments/om_feishu_2_photo.heic' },
      },
      '看图 /api/attachments/om_feishu_2_photo.heic',
      { attachmentsDir: attDir },
    );
    assert.ok(promptHeic.includes(`[image: om_feishu_2_photo.heic] (${heicPath})`), `expected [image: ...] for .heic: ${promptHeic}`);
  });

  it('mirrors Gateway uploadsDir precedence (uploadsDir > LEAF_UPLOADS_DIR > dbPath/LEAF_STATE_DB > LEAF_DATA_DIR)', () => {
    assert.equal(
      resolveUploadDir({
        uploadsDir: '/opt/explicit',
        dbPath: '/opt/db/state.db',
        env: { LEAF_UPLOADS_DIR: '/opt/env-up', LEAF_STATE_DB: '/opt/env-db/state.db', LEAF_DATA_DIR: '/opt/data' },
      }),
      path.resolve('/opt/explicit'),
    );
    assert.equal(
      resolveUploadDir({
        dbPath: '/opt/db/state.db',
        env: { LEAF_UPLOADS_DIR: '/opt/env-up', LEAF_STATE_DB: '/opt/env-db/state.db', LEAF_DATA_DIR: '/opt/data' },
      }),
      path.resolve('/opt/env-up'),
    );
    assert.equal(
      resolveUploadDir({
        dbPath: '/opt/db/state.db',
        env: { LEAF_STATE_DB: '/opt/env-db/state.db', LEAF_DATA_DIR: '/opt/data' },
      }),
      path.join(path.resolve('/opt/db'), 'uploads'),
    );
    assert.equal(
      resolveUploadDir({
        env: { LEAF_STATE_DB: '/opt/env-db/state.db', LEAF_DATA_DIR: '/opt/data' },
      }),
      path.join(path.resolve('/opt/env-db'), 'uploads'),
    );
    // Ignores SQLite file: URI and falls through to LEAF_DATA_DIR
    assert.equal(
      resolveUploadDir({
        dbPath: 'file:/opt/db/state.db?mode=ro',
        env: { LEAF_DATA_DIR: '/opt/data' },
      }),
      path.join(path.resolve('/opt/data'), 'uploads'),
    );
    assert.equal(
      resolveUploadDir({
        env: { LEAF_STATE_DB: 'file:memdb?mode=memory', LEAF_DATA_DIR: '/opt/data' },
      }),
      path.join(path.resolve('/opt/data'), 'uploads'),
    );
  });

  it('blocks arbitrary local-file path injection from untrusted payload.images/files and validates payload.attachments', () => {
    const allowedDir = path.join(tmpDir, 'attachments');
    const outsideDir = path.join(tmpDir, 'outside');
    const uploadsDir = path.join(tmpDir, 'uploads');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(uploadsDir, 'files'), { recursive: true });
    fs.mkdirSync(path.join(uploadsDir, 'images'), { recursive: true });

    const validFile = path.join(allowedDir, 'ok.png');
    const secretOutside = path.join(outsideDir, 'secret.txt');
    const symlinkInside = path.join(allowedDir, 'escape.png');
    const envInside = path.join(allowedDir, '.env');
    fs.writeFileSync(validFile, PNG_BYTES);
    fs.writeFileSync(secretOutside, 'TOP_SECRET');
    fs.symlinkSync(secretOutside, symlinkInside);
    fs.writeFileSync(envInside, 'API_KEY=secret');

    const prompt = formatAgyInboxPromptItem(
      {
        seq: 30,
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        refId: null,
        payload: {
          text: 'check attachments',
          // Untrusted Console fields must NEVER accept directPath, even inside allowedDir
          images: [
            { localPath: validFile, name: 'spoofed-img.png' },
            { filePath: secretOutside, name: 'leak.txt' },
          ],
          files: [
            { path: validFile, name: 'spoofed-file.png' },
            { localPath: '/etc/passwd', name: 'passwd' },
          ],
          // Trusted attachments still reject outside, symlink, relative, and sensitive paths
          attachments: [
            { kind: 'file', name: 'outside.txt', localPath: secretOutside },
            { kind: 'image', name: 'sym.png', localPath: symlinkInside },
            { kind: 'file', name: 'rel.txt', localPath: 'relative/path.png' },
            { kind: 'file', name: '.env', localPath: envInside },
            { kind: 'image', name: 'line1\r\nline2.png', localPath: validFile },
          ],
        },
      },
      'check attachments',
      { attachmentsDir: allowedDir, uploadsDir },
    );

    assert.equal(prompt.includes(secretOutside), false, 'outside file must be rejected');
    assert.equal(prompt.includes(symlinkInside), false, 'symlink must be rejected');
    assert.equal(prompt.includes(envInside), false, 'sensitive .env file must be rejected');
    assert.equal(prompt.includes('/etc/passwd'), false, 'arbitrary path from payload.files must be rejected');
    assert.equal(prompt.includes('spoofed-img.png'), false, 'payload.images localPath must be ignored');
    assert.equal(prompt.includes('spoofed-file.png'), false, 'payload.files path must be ignored');
    assert.ok(prompt.includes(`[image: line1 line2.png] (${fs.realpathSync(validFile)})`), `newline in label must be stripped: ${prompt}`);
  });

  it('rejects /api/files/msgId/0 false-matches, non-64-hex /api/images, symlinks, and resolves .bmp/.avif fallbacks', () => {
    const uploadsDir = path.join(tmpDir, 'uploads');
    const filesDir = path.join(uploadsDir, 'files');
    const imagesDir = path.join(uploadsDir, 'images');
    fs.mkdirSync(filesDir, { recursive: true });
    fs.mkdirSync(imagesDir, { recursive: true });

    // Existing file matching prefix `msgId` must NOT match `/api/files/msgId/0`
    fs.writeFileSync(path.join(filesDir, 'msgId.png'), PNG_BYTES);
    // Symlink in uploadsDir/files must be ignored
    const targetOutside = path.join(tmpDir, 'real.txt');
    fs.writeFileSync(targetOutside, 'secret');
    fs.symlinkSync(targetOutside, path.join(filesDir, 'sym-upload.txt'));
    // Valid .bmp and .avif blobs without meta.json
    const bmpBlob = 'a'.repeat(64);
    const avifBlob = 'b'.repeat(64);
    fs.writeFileSync(path.join(imagesDir, `${bmpBlob}.bmp`), Buffer.from('BMxxxx'));
    fs.writeFileSync(path.join(imagesDir, `${avifBlob}.avif`), Buffer.from('ftypavif'));
    // Non-64-hex image id file on disk must still be rejected
    fs.writeFileSync(path.join(imagesDir, 'shortid.png'), PNG_BYTES);

    const text = `See /api/files/msgId/0 and /api/files/sym-upload and /api/images/shortid and /api/images/${bmpBlob} and /api/images/${avifBlob}`;
    const prompt = formatAgyInboxPromptItem(
      {
        seq: 40,
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        refId: null,
        payload: { text },
      },
      text,
      { dbPath: path.join(tmpDir, 'state.db') },
    );

    assert.equal(prompt.includes('msgId.png'), false, '/api/files/msgId/0 must not match msgId.png');
    assert.equal(prompt.includes('sym-upload.txt'), false, 'symlink upload must not be resolved');
    assert.equal(prompt.includes('shortid.png'), false, 'non-64-hex /api/images id must be rejected');
    const realImagesDir = fs.realpathSync(imagesDir);
    assert.ok(prompt.includes(path.join(realImagesDir, `${bmpBlob}.bmp`)), 'must resolve .bmp fallback');
    assert.ok(prompt.includes(path.join(realImagesDir, `${avifBlob}.avif`)), 'must resolve .avif fallback');
  });

  it('canonicalizes symlinked data/uploads parent directories (e.g. cutover/current -> v4) to real file path', () => {
    const realStateDir = path.join(tmpDir, 'v4');
    const imagesDir = path.join(realStateDir, 'uploads', 'images');
    fs.mkdirSync(imagesDir, { recursive: true });
    const symlinkDir = path.join(tmpDir, 'cutover-current');
    fs.symlinkSync(realStateDir, symlinkDir);

    const blob = 'c'.repeat(64);
    const realFile = path.join(imagesDir, `${blob}.png`);
    fs.writeFileSync(realFile, PNG_BYTES);

    const prompt = formatAgyInboxPromptItem(
      {
        seq: 41,
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        refId: null,
        payload: { text: 'see screenshot', images: [`/api/images/${blob}`] },
      },
      'see screenshot',
      { dbPath: path.join(symlinkDir, 'state.db') },
    );

    const expectedReal = fs.realpathSync(realFile);
    assert.ok(prompt.includes(`(${expectedReal})`), `expected canonical realpath ${expectedReal}, got: ${prompt}`);
    assert.equal(prompt.includes(symlinkDir), false, `must not emit uncanonicalized symlink dir: ${prompt}`);
  });

  it('extracts and uploads verified local image attachments for 4-segment and legacy 3-segment IM senders across Feishu and DingTalk', async () => {
    const root = fs.realpathSync(tmpDir);
    const png = fs.readFileSync(new URL('../../../apps/console/e2e/golden/01-overview-3pane.png', import.meta.url));
    const feishuFile = path.join(root, 'om_local_feishu_img.png');
    const dingtalkFile = path.join(root, 'dt_local_dingtalk_img.png');
    const outsideFile = path.join(path.dirname(root), `outside-${Date.now()}.png`);
    fs.writeFileSync(feishuFile, png);
    fs.writeFileSync(dingtalkFile, png);
    fs.writeFileSync(outsideFile, png);
    const symlinkFile = path.join(root, 'sym_outside.png');
    fs.symlinkSync(outsideFile, symlinkFile);

    try {
      const validCases = [
        { senderId: 'im:local:feishu:ou_owner_feishu', file: feishuFile },
        { senderId: 'im:local:dingtalk:staff_owner_1', file: dingtalkFile },
        { senderId: 'im:partner-dt:dingtalk:staff_partner_2', file: dingtalkFile },
        { senderId: 'im:feishu:ou_legacy_1', file: feishuFile },
        { senderId: 'im:dingtalk:staff_legacy_1', file: dingtalkFile },
      ] as const;

      for (const { senderId, file } of validCases) {
        const expectedUrl = '/api/attachments/' + encodeURIComponent(path.basename(file));
        const item = {
          senderId,
          kind: 'user_message',
          payload: {
            text: `[image: shot.png] (${file})`,
            attachments: [{ kind: 'image', type: 'image', name: 'shot.png', localPath: file }],
          },
        };
        const urls = inboxImageUrls([item], undefined, undefined, root);
        assert.deepEqual(urls, [expectedUrl], `expected attachment URL for ${senderId}`);

        // Verify resolveInboxAttachments does not duplicate the already-present localPath.
        const resolved = resolveInboxAttachments(item, { env: { LEAF_ATTACHMENTS_DIR: root } });
        assert.equal(resolved?.length, 1, `must not duplicate existing attachment for ${senderId}`);
      }

      // Exercise real CLI/OAR native multimodal image upload for 4-segment Feishu & DingTalk rows.
      const feishuUrl = inboxImageUrls(
        [{ senderId: 'im:local:feishu:ou_owner_feishu', kind: 'user_message', payload: { attachments: [{ kind: 'image', localPath: feishuFile }] } }],
        undefined,
        undefined,
        root,
      );
      const dingtalkUrl = inboxImageUrls(
        [{ senderId: 'im:local:dingtalk:staff_owner_1', kind: 'user_message', payload: { attachments: [{ kind: 'image', localPath: dingtalkFile }] } }],
        undefined,
        undefined,
        root,
      );
      for (const [label, urls, file] of [
        ['feishu-4seg', feishuUrl, feishuFile],
        ['dingtalk-4seg', dingtalkUrl, dingtalkFile],
      ] as const) {
        const text = `[image: shot.png] (${file})`;
        for (const driver of ['oar-claude', 'oar-codex', 'oar-agy', 'codex-exec', 'cli-codex', 'agy-stream-json']) {
          using uploads = await oarUploadImages(driver, urls, { LEAF_ATTACHMENTS_DIR: root }, root, { roBinds: [root] });
          const [screen] = uploads.temporaryFiles;
          assert.ok(screen, `${label}/${driver} must produce a turn-scoped screen image`);
          const promptOut = uploads.prompt(text);
          assert.equal(promptOut.text, `[image: shot.png] (${screen})`);
          if (driver !== 'agy-stream-json') {
            assert.equal(promptOut.artifacts?.length, 1, `${label}/${driver} must attach native image artifact`);
            assert.equal(promptOut.artifacts?.[0]?.path, screen);
          }
        }
      }

      // Non-IM owners, workers, malformed im: senders, symlinks, and non-images must stay blocked.
      for (const bad of [
        { senderId: 'user', kind: 'user_message', payload: { attachments: [{ kind: 'image', localPath: feishuFile }] } },
        { senderId: 'owner', kind: 'user_message', payload: { attachments: [{ kind: 'image', localPath: feishuFile }] } },
        { senderId: 'worker-1', kind: 'user_message', payload: { attachments: [{ kind: 'image', localPath: feishuFile }] } },
        { senderId: 'im:', kind: 'user_message', payload: { attachments: [{ kind: 'image', localPath: feishuFile }] } },
        { senderId: 'im:local::ou_1', kind: 'user_message', payload: { attachments: [{ kind: 'image', localPath: feishuFile }] } },
        { senderId: 'im:feishu:', kind: 'user_message', payload: { attachments: [{ kind: 'image', localPath: feishuFile }] } },
        { senderId: 'im:local:dingtalk:staff_1', kind: 'user_message', payload: { attachments: [{ kind: 'image', localPath: symlinkFile }] } },
        { senderId: 'im:local:dingtalk:staff_1', kind: 'user_message', payload: { attachments: [{ kind: 'image', localPath: outsideFile }] } },
        { senderId: 'im:local:feishu:ou_1', kind: 'user_message', payload: { attachments: [{ kind: 'file', localPath: feishuFile }] } },
      ]) {
        assert.deepEqual(inboxImageUrls([bad], undefined, undefined, root), [], `must reject ${bad.senderId}`);
      }
    } finally {
      fs.rmSync(outsideFile, { force: true });
    }
  });
});

it('only --keep replays the pre-compact user, including its attachment path once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-keep-'));
  try {
    const localPath = path.join(dir, 'attachments', 'shot.webp');
    fs.mkdirSync(path.dirname(localPath));
    fs.writeFileSync(localPath, 'image');
    for (const kept of [false, true]) {
      for (const alreadyInText of [false, true]) {
        const old = { id: 'u', kind: 'user', role: 'user', turnId: 'old',
          summary: alreadyInText ? 'before compact ' + localPath : 'before compact',
          meta: { attachments: [{ localPath }] } };
        const compact = { id: 'c', kind: 'compact', role: 'system', summary: 'handoff' };
        const messages = [
          compact, old,
          { id: 'a', kind: 'assistant', role: 'assistant', turnId: 'old', summary: 'old reply', meta: { compactedInTurn: true } },
          { id: 'b', kind: 'user', role: 'user', turnId: 'new', summary: 'new request' },
        ];
        const store = {
          dbPath: path.join(dir, 'state.db'),
          withReadBatch: (fn: () => unknown) => fn(),
          view: { entries: () => [
            ...(kept ? [{ entryId: 'u', entryKind: 'user', position: 1 }] : []),
            { entryId: 'c', entryKind: 'compact', position: 2 },
          ] },
          messages: { listByActor: () => messages, get: (id: string) => messages.find(m => m.id === id) },
        } as never;
        const handoff = assembleCompactHandoff(store, 'root', 'c');
        const history = buildAgyContinuityHistory(store, 'root', { compactBoundary: 'c' });
        assert.ok(history?.includes('new request'));
        assert.ok(history);
        assert.ok(!history.includes('before compact'));
        assert.equal(handoff?.split('before compact').length, kept ? 2 : 1);
        const expectedPath = alreadyInText ? localPath : fs.realpathSync(localPath);
        assert.equal(handoff?.split(expectedPath).length, kept ? 2 : 1);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

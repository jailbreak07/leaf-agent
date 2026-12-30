import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { inboxImageUrls, prewarmInboxVideoKeyframes, resolveInboxAttachments } from '../src/inbox-attachments.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const tempDirs: string[] = [];

describe('video attachment keyframe prewarming', () => {
  afterEach(() => { for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
  it('extracts cached frames into image CAS and surfaces them as image URLs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-video-')); tempDirs.push(root);
    const files = path.join(root, 'files'); fs.mkdirSync(files);
    const id = 'recording-1'; fs.writeFileSync(path.join(files, `${id}.webm`), Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]));
    fs.writeFileSync(path.join(files, `${id}.meta.json`), JSON.stringify({ ext: '.webm', name: 'recording.webm' }));
    const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'ffmpeg'), `#!/bin/sh\nout=""\nfor arg in "$@"; do out="$arg"; done\nmkdir -p "$(dirname "$out")"\nprintf '${PNG.toString('hex').match(/../g)!.map((x) => `\\x${x}`).join('')}' | xxd -r -p > "$out.tmp"\ncp "$out.tmp" "$(dirname "$out")/frame-01.png"\n`);
    fs.chmodSync(path.join(bin, 'ffmpeg'), 0o755);
    const previous = process.env.PATH; process.env.PATH = `${bin}:${previous}`;
    try {
      const item = { senderId: 'user', kind: 'user_message', payload: { files: [`/api/files/${id}`] } };
      await prewarmInboxVideoKeyframes([item], undefined, root);
      const urls = inboxImageUrls([item], undefined, root);
      assert.equal(urls.length, 1);
      const pngName = fs.readdirSync(path.join(root, 'images')).find((name) => name.endsWith('.png'));
      assert.ok(pngName, 'expected extracted PNG in uploads/images');
      const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'images', pngName))).digest('hex');
      assert.equal(urls[0], `/api/images/${hash}`);
      const meta = JSON.parse(fs.readFileSync(path.join(root, 'images', `${hash}.meta.json`), 'utf8')) as {
        mime?: string;
        source?: string;
      };
      assert.equal(meta.mime, 'image/png');
      assert.equal(meta.source, 'video-keyframe');
      assert.deepEqual(resolveInboxAttachments(item, { env: { LEAF_UPLOADS_DIR: root } }), [{ type: 'image', localPath: fs.realpathSync(path.join(root, 'images', `${hash}.png`)) }]);
    } finally { process.env.PATH = previous; }
  });
  it('fails closed for traversal and missing ffmpeg', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-video-')); tempDirs.push(root);
    fs.mkdirSync(path.join(root, 'files')); fs.writeFileSync(path.join(root, 'files', 'bad.webm'), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    const item = { senderId: 'user', kind: 'user_message', payload: { files: ['/api/files/../bad'] } };
    await prewarmInboxVideoKeyframes([item], undefined, root);
    assert.deepEqual(inboxImageUrls([item], undefined, root), []);
  });
});

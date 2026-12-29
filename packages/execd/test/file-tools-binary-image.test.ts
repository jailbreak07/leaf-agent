import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createSandboxDriver, runRead, type SharedToolRuntimeContext } from '../src/index.ts';

const dirs: string[] = [];
describe('binary image read summaries', () => {
  afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
  it('summarizes common image headers and preserves text reads', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-images-')); dirs.push(root);
    const files: Record<string, Buffer> = {
      png: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8), Buffer.from([0, 0, 0, 2, 0, 0, 0, 3])]),
      gif: Buffer.from('GIF89a' + String.fromCharCode(2, 0, 3, 0), 'binary'),
      jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 0, 0x0b, 8, 0, 3, 0, 2, 0, 0]),
      webp: Buffer.from([...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WEBPVP8X'), 0, 0, 0, 0, 1, 1, 0, 0, 2, 0, 0]),
    };
    for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(root, name), bytes);
    fs.writeFileSync(path.join(root, 'text.txt'), 'hello\n');
    const ctx: SharedToolRuntimeContext = { worktreeRoot: root, cwd: root, writeScope: ['.'], sandbox: createSandboxDriver({ mode: 'local' }), actorId: 'test' };
    for (const [name, mime] of [['png', 'image/png'], ['gif', 'image/gif'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp']] as const) {
      const result = await runRead({ path: name }, ctx);
      assert.equal(result.isError, false);
      assert.match(result.text, new RegExp(`Binary image: ${mime}`));
      assert.match(result.text, /bytes/);
    }
    assert.equal((await runRead({ path: 'text.txt' }, ctx)).text, 'hello\n');
  });
});

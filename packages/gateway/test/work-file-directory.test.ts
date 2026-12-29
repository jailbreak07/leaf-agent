import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { startGatewayStack } from './helpers/stack.ts';

it('pages visible work files in directory-first order and reports the full count', async (t) => {
  const stack = await startGatewayStack({ createWorkDir: true });
  t.after(stack.cleanup);
  const dir = path.join(stack.workDir, 'listing');
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(dir, '.git'));
  fs.mkdirSync(path.join(dir, 'zz-dir'));
  const page = async (query = '') => {
    const res = await fetch(stack.baseUrl + '/api/work-file?path=' + encodeURIComponent(dir) + query);
    assert.equal(res.status, 200);
    return res.json();
  };
  const names = Array.from({ length: 501 }, (_, i) => String(i).padStart(3, '0') + '.txt');
  const add = (name: string) => fs.writeFileSync(path.join(dir, name), 'ok');
  names.slice(0, 199).forEach(add);
  assert.partialDeepStrictEqual(await page(), { total: 200, size: 200, truncated: false });
  names.slice(199).forEach(add);
  const first = await page();
  assert.partialDeepStrictEqual(first, { total: 502, size: 502, truncated: true });
  assert.equal(first.entries.length, 200);
  const rest = await page('&offset=200&limit=400');
  assert.partialDeepStrictEqual(rest, { total: 502, truncated: false });
  assert.deepEqual([...first.entries, ...rest.entries].map(e => e.name), ['zz-dir', ...names]);
  assert.equal((await page('&limit=99999')).entries.length, 500);
  assert.deepEqual((await page('&offset=502')).entries, []);
});

it('reads the exact file named by each directory entry, including literal # and percent escapes', async (t) => {
  const stack = await startGatewayStack({ createWorkDir: true });
  t.after(stack.cleanup);
  const dir = path.join(stack.workDir, 'listing');
  fs.mkdirSync(dir);
  const names = ['验收', '验收#2.md', '报价 单.md', '报价%20单.md', 'README.md', 'README%2Emd'];
  for (const name of names) fs.writeFileSync(path.join(dir, name), 'content ' + name);
  const read = async (target: string) => {
    const res = await fetch(stack.baseUrl + '/api/work-file?path=' + encodeURIComponent(target));
    assert.equal(res.status, 200);
    return res.json();
  };
  const { entries } = await read(dir);
  assert.equal(entries.length, names.length);
  for (const entry of entries) {
    const file = await read(entry.path);
    assert.equal(file.name, entry.name);
    assert.equal(file.text, 'content ' + entry.name);
  }
});

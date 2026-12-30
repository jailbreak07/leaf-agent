import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { fetchJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

it('suggests a container workspace, prefers visible project directories and preserves a saved choice', async t => {
  const stack = await startGatewayStack({
    gatewayOptions: ({ dir }) => ({
      env: { HOME: dir, LEAF_DATA_DIR: dir, LEAF_CONTAINER_ISOLATED: '1' },
    }),
  });
  t.after(stack.cleanup);
  const root = path.join(stack.dir, 'workspaces');
  const status = async () => (await fetchJson(stack.baseUrl + '/api/onboarding/status')).body;
  const fresh = await status();
  assert.equal(fresh.containerIsolated, true);
  assert.equal(fresh.suggestedWorkspaceDir, root);
  assert.equal(fresh.workspaceValid, true);
  assert.equal(fs.existsSync(root), false);

  for (const name of ['.hidden', 'second', 'first']) fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, 'afile'), '');
  const mounted = await status();
  assert.equal(mounted.suggestedWorkspaceDir, path.join(root, 'first'));
  assert.equal(mounted.defaultWorkspaceDir, mounted.suggestedWorkspaceDir);
  assert.equal(mounted.workspaceValid, true);
  assert.equal(mounted.workspaceExists, true);

  const workspaceDir = path.join(root, 'second');
  const saved = await fetchJson(stack.baseUrl + '/api/settings', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { workspaceDir } }),
  });
  assert.equal(saved.status, 200, saved.raw);
  assert.equal((await status()).suggestedWorkspaceDir, fs.realpathSync(workspaceDir));
});

for (const { isolated, loopback, override } of [
  { isolated: true, loopback: false, override: undefined },
  { isolated: true, loopback: false, override: 'http://models.internal:11434' },
  { isolated: true, loopback: true, override: undefined },
  { isolated: false, loopback: false, override: 'http://models.internal:11434' },
]) {
  it(`probes host Ollama only after isolated loopback failure (isolated=${isolated}, loopback=${loopback}, override=${!!override})`, async t => {
    const attempts: string[] = [];
    const local = 'http://127.0.0.1:11434';
    const host = override ?? 'http://host.docker.internal:11434';
    const stack = await startGatewayStack({
      gatewayOptions: ({ dir }) => ({
        env: { HOME: dir, LEAF_DATA_DIR: dir, PATH: '', LEAF_CONTAINER_ISOLATED: isolated ? '1' : '0', LEAF_OLLAMA_BASE_URL: override },
        fetchImpl: async input => {
          const url = String(input);
          if (!url.endsWith('/api/tags')) return Response.json({ data: [] });
          attempts.push(url);
          if (url.startsWith(local) && !loopback) throw new Error('unreachable');
          return Response.json({ models: [{ name: 'chat' }, { name: 'embedding' }] });
        },
      }),
    });
    t.after(stack.cleanup);
    const endpoint = isolated && !loopback ? host : local;
    const url = stack.baseUrl + '/api/onboarding/local-tools?quick=1';
    const { body } = await fetchJson<{ localModels: { runtime: string; endpoint: string; models: string[] }[] }>(url);
    const ollama = body.localModels.find(m => m.runtime === 'ollama');
    assert.equal(ollama?.endpoint, endpoint);
    assert.deepEqual(ollama?.models, isolated || loopback ? ['chat'] : []);
    await fetchJson(url);
    assert.deepEqual(attempts, [local, ...(isolated && !loopback ? [host] : [])].map(base => base + '/api/tags'));
  });
}

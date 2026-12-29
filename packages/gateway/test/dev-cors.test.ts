import assert from 'node:assert/strict';
import { it } from 'node:test';
import { startGatewayStack } from './helpers/stack.ts';

const origin = 'http://localhost:5173';
function setup(origins?: string) {
  return startGatewayStack({ gatewayOptions: { env: { LEAF_DEV_CORS_ORIGINS: origins } } });
}

function writeTheme(baseUrl: string, origin: string) {
  return fetch(baseUrl + '/api/settings', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ key: 'theme', value: 'dark' }),
  });
}

it('leaves Gateway CORS disabled by default and rejects cross-origin writes', async t => {
  const stack = await setup();
  t.after(stack.cleanup);
  for (const method of ['OPTIONS', 'GET']) {
    const result = await fetch(stack.baseUrl + '/api/settings', { method, headers: { origin } });
    assert.equal(result.headers.has('access-control-allow-origin'), false);
    assert.equal(result.headers.has('access-control-allow-credentials'), false);
  }
  assert.equal((await writeTheme(stack.baseUrl, origin)).status, 403);
});

it('allows only configured loopback origins on API requests and preflights', async t => {
  const other = 'http://[::1]:5174';
  const stack = await setup(' *, https://example.org, ' + origin + ', ' + other + ', null, http://127.0.0.1:4000/path');
  t.after(stack.cleanup);
  for (const allowed of [origin, other]) {
    const preflight = await fetch(stack.baseUrl + '/api/settings', {
      method: 'OPTIONS', headers: { origin: allowed, 'access-control-request-method': 'POST' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), allowed);
    assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
    assert.match(preflight.headers.get('access-control-allow-methods')!, /POST/);
    assert.match(preflight.headers.get('access-control-allow-headers')!, /X-Leaf-Db-Epoch/i);
    assert.equal(preflight.headers.get('vary'), 'Origin');
    const saved = await writeTheme(stack.baseUrl, allowed);
    assert.equal(saved.status, 200, await saved.text());
    assert.equal(saved.headers.get('access-control-allow-origin'), allowed);
    assert.equal(saved.headers.get('access-control-allow-credentials'), 'true');
    assert.match(saved.headers.get('vary')!, /Origin/i);
  }
  for (const denied of ['null', 'https://example.org', 'http://localhost:5174', 'http://127.0.0.1:4000']) {
    const result = await writeTheme(stack.baseUrl, denied);
    assert.equal(result.status, 403);
    assert.equal(result.headers.has('access-control-allow-origin'), false);
  }
  const health = await fetch(stack.baseUrl + '/healthz', { headers: { origin } });
  assert.equal(health.headers.has('access-control-allow-origin'), false);
});

it('varies cached bootstrap responses by both request origin and encoding', async t => {
  const stack = await setup(origin);
  t.after(stack.cleanup);
  const url = stack.baseUrl + '/api/bootstrap';
  const response = await fetch(url, { headers: { origin } });
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  const etag = response.headers.get('etag');
  assert.ok(etag);
  const cached = await fetch(url, { headers: { origin, 'if-none-match': etag } });
  assert.equal(cached.status, 304);
  for (const result of [response, cached]) {
    assert.equal(result.headers.get('access-control-allow-origin'), origin);
    const vary = result.headers.get('vary')?.toLowerCase().split(/,\s*/);
    assert.deepEqual(vary?.sort(), ['accept-encoding', 'origin']);
  }
});

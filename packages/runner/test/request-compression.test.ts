import assert from 'node:assert/strict';
import { it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createProviderFetch } from '../src/pi-core/request-compression.ts';

const url = 'https://api.anthropic.com/v1/messages?beta=true';
const body = JSON.stringify({ text: '图'.repeat(500) }); // < 1024 code units, > 1024 bytes
const init = {
  method: 'POST', body,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(body)) },
};

it('applies the threshold in bytes, never double-compresses, and leaves the SDK request intact', async (t) => {
  const send = createProviderFetch('anthropic-messages');
  const calls: RequestInit[] = [];
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (_input, options) => {
    calls.push(options);
    return new Response();
  });
  t.after(() => { globalThis.fetch = originalFetch; });
  await send(url, { ...init, body: 'x'.repeat(1023) });
  await send(url, { ...init, headers: { ...init.headers, 'Content-Encoding': 'br' } });
  await send(url, { ...init, method: 'PUT' });
  await send(url, init);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map(c => new Headers(c.headers).get('content-encoding')), [null, 'br', null, 'gzip']);
  assert.equal(new Headers(calls[3].headers).has('content-length'), false);
  assert.deepEqual(gunzipSync(calls[3].body as Buffer), Buffer.from(body));
  assert.equal(new Headers(init.headers).get('content-length'), String(Buffer.byteLength(body)));
});

for (const [status, error] of [[415, ''], [400, 'unsupported content-encoding: gzip']] as const) {
  it(`replays the identical plain request once after ${status} encoding rejection and remembers success`, async t => {
    const send = createProviderFetch('anthropic-messages');
    const calls: RequestInit[] = [];
    const originalFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (_input, options) => {
      calls.push(options);
      return calls.length === 1 ? new Response(error, { status }) : new Response('ok');
    });
    t.after(() => { globalThis.fetch = originalFetch; });
    assert.equal((await send(url, init)).status, 200);
    await send(url, init);
    assert.equal(calls.length, 3);
    assert.deepEqual(gunzipSync(calls[0].body as Buffer), Buffer.from(body));
    assert.equal(calls[1], init);
    assert.equal(calls[2], init);
  });
}

it('does not replay unrelated 400s, service errors, or ambiguous network failures', async t => {
  const send = createProviderFetch('anthropic-messages');
  let calls = 0;
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls > 2) throw new Error('disconnected');
    return new Response('invalid model', { status: calls === 1 ? 400 : 503 });
  });
  t.after(() => { globalThis.fetch = originalFetch; });
  assert.equal(await (await send(url, init)).text(), 'invalid model');
  assert.equal((await send(url, init)).status, 503);
  await assert.rejects(send(url, init), /disconnected/);
  assert.equal(calls, 3);
});

it('handles a split rejection without looping when plain JSON is also rejected', async t => {
  const send = createProviderFetch('anthropic-messages');
  let count = 0;
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async () => {
    count++;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('{"error":"request_body_'));
        controller.enqueue(Buffer.from('encoding_unsupported"}'));
        controller.close();
      },
    }), { status: 400 });
  });
  t.after(() => { globalThis.fetch = originalFetch; });
  const response = await send(url, init);
  assert.equal(count, 2);
  assert.deepEqual(await response.json(), { error: 'request_body_encoding_unsupported' });
});
